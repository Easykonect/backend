/**
 * Bank service with PAYMENT_PROVIDER=9psb: the bank list, the account-name
 * check, saving accounts, and 9PSB's code for a saved account
 */

const cache = new Map<string, string>();

const mockRedis = {
  status: 'ready',
  on: jest.fn(),
  script: jest.fn(),
  evalsha: jest.fn(),
  get: jest.fn(),
  setex: jest.fn(),
};

jest.mock('ioredis', () => ({ __esModule: true, default: jest.fn(() => mockRedis) }));
jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: {
    providerBankAccount: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    withdrawal: { count: jest.fn() },
    payoutSchedule: { findFirst: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/paystack', () => ({
  ...jest.requireActual('@/lib/paystack'),
  paystack: {
    listBanks: jest.fn(),
    resolveAccount: jest.fn(),
    createTransferRecipient: jest.fn(),
  },
}));
jest.mock('@/lib/ninepsb', () => ({
  ...jest.requireActual('@/lib/ninepsb'),
  isNinePsbConfigured: jest.fn(),
  ninePsb: { listBanks: jest.fn(), accountEnquiry: jest.fn() },
}));
jest.mock('@/lib/payment-provider', () => ({
  paymentProvider: jest.fn(),
  usesNinePsb: jest.fn(),
}));

import prisma from '@/lib/prisma';
import { paystack } from '@/lib/paystack';
import { isNinePsbConfigured, ninePsb } from '@/lib/ninepsb';
import { paymentProvider, usesNinePsb } from '@/lib/payment-provider';
import {
  addProviderBankAccount,
  listBanks,
  nipBankCodeForAccount,
  verifyBankAccount,
} from '@/services/bank.service';

const PROVIDER_ID = '66e2b4c1f0a9d83b5c7e1a26';
const ACCOUNT_ID = '66e2b4c1f0a9d83b5c7e1a31';

// Deliberately out of order, to show the list is sorted by name
const NIP_BANKS = [
  { BankCode: '000014', BankName: 'Zenith Bank Plc', BankLongCode: '000014' },
  { BankCode: '000013', BankName: ' GTBank Plc ', BankLongCode: '058152052' },
  { BankCode: '000001', BankName: 'Access Bank', BankLongCode: '044150149' },
];

const GTB = '000013';

let userCount = 0;
const newUser = () => `66e2b4c1f0a9d83b5c7e${(++userCount).toString(16).padStart(4, '0')}`;

const enquiry = (code: string, name?: string) => ({
  code,
  message: 'msg',
  customer: { account: { number: '0123456785', bank: GTB, name } },
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);

  cache.clear();
  mockRedis.get.mockReset().mockImplementation(async (key: string) => cache.get(key) ?? null);
  mockRedis.setex.mockReset().mockImplementation(async (key: string, _ttl: number, value: string) => {
    cache.set(key, value);
    return 'OK';
  });
  mockRedis.script.mockReset().mockRejectedValue(new Error('Connection is closed.'));
  mockRedis.evalsha.mockReset().mockRejectedValue(new Error('Connection is closed.'));

  (paystack.listBanks as jest.Mock).mockReset();
  (paystack.resolveAccount as jest.Mock).mockReset();
  (paystack.createTransferRecipient as jest.Mock).mockReset();

  (paymentProvider as jest.Mock).mockReset().mockReturnValue('9psb');
  (usesNinePsb as jest.Mock).mockReset().mockReturnValue(true);
  (isNinePsbConfigured as jest.Mock).mockReset().mockReturnValue(true);
  (ninePsb.listBanks as jest.Mock)
    .mockReset()
    .mockResolvedValue({ code: '00', message: 'Success', BankList: NIP_BANKS });
  (ninePsb.accountEnquiry as jest.Mock).mockReset().mockResolvedValue(enquiry('00', 'ADA OBI'));

  (prisma.providerBankAccount.findFirst as jest.Mock).mockReset().mockResolvedValue(null);
  (prisma.providerBankAccount.update as jest.Mock).mockReset().mockResolvedValue({});
  (prisma.providerBankAccount.count as jest.Mock).mockReset().mockResolvedValue(0);
  (prisma.providerBankAccount.create as jest.Mock).mockReset().mockImplementation(async ({ data }) => ({
    id: ACCOUNT_ID,
    ...data,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  (prisma.$transaction as jest.Mock).mockReset().mockImplementation(async (operations: unknown[]) => Promise.all(operations));
});

describe('listBanks with 9PSB', () => {
  it('returns 9PSB’s banks in Paystack’s shape, sorted by name, without calling Paystack', async () => {
    const banks = await listBanks();

    expect(banks.map((b) => b.name)).toEqual(['Access Bank', 'GTBank Plc', 'Zenith Bank Plc']);
    expect(banks[1]).toMatchObject({
      id: '000013',
      name: 'GTBank Plc',
      code: '000013',
      slug: 'gtbank-plc',
      longcode: '058152052',
      active: true,
      country: 'Nigeria',
      currency: 'NGN',
      type: 'nuban',
    });
    expect(paystack.listBanks).not.toHaveBeenCalled();
  });
});

describe('verifyBankAccount with 9PSB', () => {
  it('returns the name 9PSB gives and never asks Paystack', async () => {
    await expect(verifyBankAccount(newUser(), '0123456785', GTB)).resolves.toEqual({
      accountNumber: '0123456785',
      accountName: 'ADA OBI',
      bankId: null,
      bankCode: GTB,
      bankName: 'GTBank Plc',
      verified: true,
    });

    expect(ninePsb.accountEnquiry).toHaveBeenCalledWith('0123456785', GTB);
    expect(paystack.resolveAccount).not.toHaveBeenCalled();
  });

  it.each(['07', '16'])('answers VERIFICATION_FAILED for 9PSB code %s', async (code) => {
    (ninePsb.accountEnquiry as jest.Mock).mockResolvedValue(enquiry(code));

    await expect(verifyBankAccount(newUser(), '0123456785', GTB)).rejects.toMatchObject({
      extensions: { code: 'VERIFICATION_FAILED' },
    });
    expect(paystack.resolveAccount).not.toHaveBeenCalled();
  });

  it('answers PAYSTACK_ERROR (unavailable) for code 96', async () => {
    (ninePsb.accountEnquiry as jest.Mock).mockResolvedValue(enquiry('96'));

    await expect(verifyBankAccount(newUser(), '0123456785', GTB)).rejects.toMatchObject({
      extensions: { code: 'PAYSTACK_ERROR' },
    });
    expect(paystack.resolveAccount).not.toHaveBeenCalled();
  });

  it('answers PAYSTACK_ERROR (unavailable) when the lookup throws', async () => {
    (ninePsb.accountEnquiry as jest.Mock).mockRejectedValue(new Error('timeout'));

    await expect(verifyBankAccount(newUser(), '0123456785', GTB)).rejects.toMatchObject({
      extensions: { code: 'PAYSTACK_ERROR' },
    });
    expect(paystack.resolveAccount).not.toHaveBeenCalled();
  });
});

describe('addProviderBankAccount with 9PSB', () => {
  it('saves 9PSB’s code as both codes, creates no Paystack recipient and looks for duplicates under either code', async () => {
    await addProviderBankAccount(PROVIDER_ID, { bankCode: GTB, accountNumber: '0123456785' }, newUser());

    expect(prisma.providerBankAccount.findFirst).toHaveBeenCalledWith({
      where: {
        providerId: PROVIDER_ID,
        accountNumber: '0123456785',
        OR: [{ bankCode: GTB }, { nipBankCode: GTB }],
      },
    });
    expect(paystack.createTransferRecipient).not.toHaveBeenCalled();
    expect(prisma.providerBankAccount.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bankCode: GTB,
        nipBankCode: GTB,
        recipientCode: null,
        accountName: 'ADA OBI',
      }),
    });
  });
});

describe('nipBankCodeForAccount', () => {
  const account = { providerId: PROVIDER_ID, accountNumber: '0123456785', bankCode: '058', bankName: 'GTBank Plc' };

  it('returns the saved code without fetching banks', async () => {
    (prisma.providerBankAccount.findFirst as jest.Mock).mockResolvedValue({ id: ACCOUNT_ID, nipBankCode: '000013' });

    await expect(nipBankCodeForAccount(account)).resolves.toBe('000013');

    expect(ninePsb.listBanks).not.toHaveBeenCalled();
    expect(prisma.providerBankAccount.update).not.toHaveBeenCalled();
  });

  it('matches the bank from 9PSB’s list and saves the code on the account', async () => {
    (prisma.providerBankAccount.findFirst as jest.Mock).mockResolvedValue({ id: ACCOUNT_ID, nipBankCode: null });

    await expect(nipBankCodeForAccount(account)).resolves.toBe('000013');

    expect(prisma.providerBankAccount.update).toHaveBeenCalledWith({
      where: { id: ACCOUNT_ID },
      data: { nipBankCode: '000013' },
    });
  });

  it('returns null when no bank matches', async () => {
    (prisma.providerBankAccount.findFirst as jest.Mock).mockResolvedValue({ id: ACCOUNT_ID, nipBankCode: null });

    await expect(
      nipBankCodeForAccount({ ...account, bankCode: '999', bankName: 'Nonexistent Microfinance' })
    ).resolves.toBeNull();

    expect(prisma.providerBankAccount.update).not.toHaveBeenCalled();
  });
});
