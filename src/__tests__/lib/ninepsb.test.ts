/**
 * 9PSB client: signing in and reusing the token, how failures are classified,
 * request shapes and the payment notification hash
 */

jest.mock('@/config', () => ({
  config: {
    payment: {
      ninePsb: {
        baseUrl: 'https://baastest.9psb.com.ng',
        publicKey: 'PUBLIC',
        privateKey: 'PRIVATE',
        notificationPassword: 'notify-secret',
        settlementAccountNumber: '1100076684',
        settlementAccountName: 'Easykonnet Ltd',
      },
    },
  },
}));

import crypto from 'crypto';
import { config } from '@/config';
import {
  confirmPayment,
  createDynamicAccount,
  isValidNotificationHash,
  listBanks,
  NinePsbRequestError,
  resetNinePsbTokens,
  transferFunds,
  transferHash,
  transferOutcome,
  transferStatus,
  transferStatusOutcome,
  type PaymentNotification,
} from '@/lib/ninepsb';

const originalFetch = global.fetch;
const fetchMock = jest.fn();

const respond = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce({ ok: status >= 200 && status < 300, status, json: async () => body });

const signedIn = (token = 'token-1', expiresIn = 7200) =>
  respond({ access_token: token, expires_in: expiresIn, code: '00', message: 'Success' });

const urls = () => fetchMock.mock.calls.map(([url]) => url);
const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);
const authOf = (call: number) => fetchMock.mock.calls[call][1].headers.Authorization;

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  resetNinePsbTokens();
  jest.useRealTimers();
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe('signing in', () => {
  it('signs in with the key pair, then sends the token', async () => {
    signedIn();
    respond({ code: '00', BankList: [] });

    await listBanks();

    expect(urls()).toEqual([
      'https://baastest.9psb.com.ng/ipaymw-api/v1/merchant/authenticate',
      'https://baastest.9psb.com.ng/ipaymw-api/v1/merchant/transfer/getbanks',
    ]);
    expect(bodyOf(0)).toEqual({ publickey: 'PUBLIC', privatekey: 'PRIVATE' });
    expect(authOf(1)).toBe('Bearer token-1');
  });

  it('reuses the token until shortly before it expires, per service', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-27T10:00:00Z') });
    signedIn('transfer-token');
    respond({ code: '00', BankList: [] });
    respond({ code: '00', BankList: [] });
    signedIn('va-token');
    respond({ code: '47', transactions: [] });

    await listBanks();
    await listBanks();
    await confirmPayment({ accountNumber: '5036610010', reference: 'EKT1' });

    expect(urls().filter((url) => url.endsWith('/authenticate'))).toHaveLength(2);
    expect(authOf(2)).toBe('Bearer transfer-token');
    expect(authOf(4)).toBe('Bearer va-token');

    // 1 hour 56 minutes later the 2-hour token is about to expire
    jest.setSystemTime(new Date('2026-11-27T11:56:00Z'));
    signedIn('transfer-token-2');
    respond({ code: '00', BankList: [] });

    await listBanks();

    expect(authOf(6)).toBe('Bearer transfer-token-2');
  });

  it('signs in once for requests made at the same time', async () => {
    signedIn();
    respond({ code: '00', BankList: [] });
    respond({ code: '00', BankList: [] });

    await Promise.all([listBanks(), listBanks()]);

    expect(urls().filter((url) => url.endsWith('/authenticate'))).toHaveLength(1);
  });

  it('replaces a token 9PSB no longer accepts, once', async () => {
    signedIn('stale');
    respond({ code: 'S1', message: 'Invalid Credential' });
    signedIn('fresh');
    respond({ code: '00', BankList: [{ BankCode: '120001', BankName: '9PSB', BankLongCode: '120001' }] });

    const banks = await listBanks();

    expect(banks.BankList).toHaveLength(1);
    expect(authOf(3)).toBe('Bearer fresh');
  });

  it('fails when 9PSB rejects the fresh token too (bad keys or our IP)', async () => {
    signedIn('a');
    respond({ code: 'S1', message: 'Invalid Credential' });
    signedIn('b');
    respond({ code: 'S1', message: 'Invalid Credential' });

    await expect(listBanks()).rejects.toMatchObject({ name: 'NinePsbRequestError', code: 'S1' });
  });

  it('fails when signing in is refused', async () => {
    respond({ code: 'S1', message: 'Invalid Credential' });

    await expect(listBanks()).rejects.toMatchObject({ code: 'S1', message: '9PSB sign-in failed: Invalid Credential' });
  });
});

describe('failures', () => {
  it.each([
    ['the request times out', () => fetchMock.mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))],
    [
      'the reply is not JSON',
      () => fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    ],
  ])('leaves the status and code unset when %s, since the outcome is unknown', async (_label, fail) => {
    signedIn();
    fail();

    const error = await listBanks().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NinePsbRequestError);
    expect(error).toMatchObject({ httpStatus: undefined, code: undefined });
  });

  it('records the HTTP status when 9PSB answers with an error', async () => {
    signedIn();
    respond({ message: 'Server error' }, 500);

    await expect(listBanks()).rejects.toMatchObject({ httpStatus: 500 });
  });

  it('returns business answers such as "not found" for the caller to read', async () => {
    signedIn();
    respond({ transactions: [], code: '47', message: 'Transaction not found' });

    await expect(confirmPayment({ accountNumber: '5036610010', reference: 'EKT1' })).resolves.toMatchObject({
      code: '47',
    });
  });
});

describe('virtual accounts', () => {
  it('creates a one-time account for the exact amount', async () => {
    signedIn();
    respond({ code: '00', customer: { account: { number: '5036610010' } } });

    await createDynamicAccount({
      reference: 'EKTABC',
      amount: 15000,
      description: 'Easykonnet booking',
      accountName: 'Easykonnet Booking 1234ABCD',
      expiryHours: 2,
    });

    expect(urls()[1]).toBe('https://baastest.9psb.com.ng/iva-api/v1/merchant/virtualaccount/create');
    expect(bodyOf(1)).toEqual({
      transaction: { reference: 'EKTABC' },
      order: { amount: 15000, currency: 'NGN', description: 'Easykonnet booking', country: 'NGA', amounttype: 'EXACT' },
      customer: { account: { name: 'Easykonnet Booking 1234ABCD', type: 'DYNAMIC', expiry: { hours: 2 } } },
    });
  });

  it('confirms a payment by session id and amount', async () => {
    signedIn();
    respond({ code: '00', transactions: [] });

    await confirmPayment({ accountNumber: '5036610010', sessionId: 'S1', amount: 1500 });

    expect(bodyOf(1)).toEqual({ accountnumber: '5036610010', sessionid: 'S1', amount: 1500 });
  });
});

describe('notification hash', () => {
  const notification = (overrides: Partial<PaymentNotification> = {}): PaymentNotification => ({
    transaction: { reference: 'EKT1', sessionid: '100004241127', date: '2026-11-27T10:00:00' },
    order: { amount: 120.0, currency: 'NGN' },
    customer: {
      account: { number: '5036610010', senderaccountnumber: '0123456789', senderbankcode: '000013' },
    },
    ...overrides,
  });

  // Password, sender account, sender bank code, virtual account, amount with two decimals
  const hashOf = (amount: string) =>
    crypto
      .createHash('sha512')
      .update(`notify-secret0123456789000013${'5036610010'}${amount}`)
      .digest('hex')
      .toUpperCase();

  it('accepts the hash 9PSB computes, formatting the amount with two decimals', () => {
    expect(isValidNotificationHash({ ...notification(), hash: hashOf('120.00') })).toBe(true);
  });

  it('accepts a lowercase hash', () => {
    expect(isValidNotificationHash({ ...notification(), hash: hashOf('120.00').toLowerCase() })).toBe(true);
  });

  it.each([
    ['a different amount', () => ({ ...notification({ order: { amount: 1200 } }), hash: hashOf('120.00') })],
    ['the amount hashed without decimals', () => ({ ...notification(), hash: hashOf('120') })],
    ['no hash', () => notification()],
  ])('rejects %s', (_label, build) => {
    expect(isValidNotificationHash(build())).toBe(false);
  });
});

describe('transfers', () => {
  const ninePsbConfig = config.payment.ninePsb as unknown as Record<string, string>;
  const original = { ...ninePsbConfig };

  afterEach(() => {
    Object.assign(ninePsbConfig, original);
  });

  it('reproduces the transfer hash in 9PSB’s documentation', () => {
    ninePsbConfig.privateKey = 'tBCgpPr6VknT7EoBhSGpsIyWuGf';
    ninePsbConfig.settlementAccountNumber = '1100076684';

    expect(
      transferHash({
        accountNumber: '1003245246',
        bankCode: '00015',
        amount: 350.75,
        reference: 'VT2306240143221672345643217',
      })
    ).toBe(
      'BFC5C4A2F8F60585F04E3113B95EDA3319F1D89ED27E85B335EC1942DB76B595230879733820DABD222456D56A9A07F63B69053FA9C45189C70B81CDEC1BBFCC'
    );
  });

  it('posts the transfer with the sending account, a two-decimal amount, the hash and the token', async () => {
    signedIn('transfer-token');
    respond({ code: '00', transaction: { linkingreference: 'LNK1' } });

    const input = {
      reference: 'EKW123',
      amount: 4950,
      accountNumber: '0123456789',
      bankCode: '000013',
      accountName: 'ADA OBI',
      description: 'Easykonnet withdrawal',
    };
    const answer = await transferFunds(input);

    expect(answer.transaction?.linkingreference).toBe('LNK1');
    expect(urls()[1]).toBe('https://baastest.9psb.com.ng/ipaymw-api/v1/merchant/account/transfer');
    expect(authOf(1)).toBe('Bearer transfer-token');
    expect(bodyOf(1)).toEqual({
      transaction: { reference: 'EKW123' },
      order: { amount: 4950, description: 'Easykonnet withdrawal', currency: 'NGN', country: 'NGA' },
      customer: {
        account: {
          number: '0123456789',
          bank: '000013',
          name: 'ADA OBI',
          senderaccountnumber: '1100076684',
          sendername: 'Easykonnet Ltd',
        },
      },
      hash: transferHash(input),
    });
    expect(typeof bodyOf(1).order.amount).toBe('number');
  });

  it('rounds the amount to two decimals', async () => {
    signedIn();
    respond({ code: '00' });

    await transferFunds({
      reference: 'EKW1',
      amount: 10.005 + 0.1,
      accountNumber: '0123456789',
      bankCode: '000013',
      accountName: 'ADA OBI',
      description: 'x',
    });

    expect(bodyOf(1).order.amount).toBe(10.11);
  });

  it('refuses a reference longer than 30 characters before any request', () => {
    expect(() =>
      transferFunds({
        reference: 'E'.repeat(31),
        amount: 100,
        accountNumber: '0123456789',
        bankCode: '000013',
        accountName: 'ADA OBI',
        description: 'x',
      })
    ).toThrow(/30 characters/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks a transfer by its encoded reference', async () => {
    signedIn();
    respond({ code: '00' });

    await transferStatus('EKW 1/2');

    expect(urls()[1]).toBe(
      'https://baastest.9psb.com.ng/ipaymw-api/v1/merchant/account/transfer/status?reference=EKW%201%2F2'
    );
  });

  it.each([
    ['00', 'sent'],
    ['07', 'refused'],
    ['51', 'refused'],
    ['74', 'refused'],
    ['72', 'refused'],
    ['09', 'unknown'],
    ['94', 'unknown'],
    ['97', 'unknown'],
    ['99', 'unknown'],
    [undefined, 'unknown'],
  ])('reads transfer code %s as %s', (code, outcome) => {
    expect(transferOutcome(code)).toBe(outcome);
  });

  it.each([
    ['15', 'missing'],
    ['25', 'missing'],
    ['00', 'sent'],
    ['07', 'refused'],
    ['09', 'unknown'],
    [undefined, 'unknown'],
  ])('reads status code %s as %s', (code, outcome) => {
    expect(transferStatusOutcome(code)).toBe(outcome);
  });
});
