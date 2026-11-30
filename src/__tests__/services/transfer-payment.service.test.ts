/**
 * Bank transfer payments through 9PSB
 *
 *   - startTransferPayment: switched off, reusing an open account, issuing one
 *   - processTransferPayment: once per transfer, first payment pays the
 *     booking, a second one is kept apart, wrong amounts and unknown accounts
 *   - handleTransferNotification: credentials, hash, confirming with 9PSB
 *   - checkTransferPayment and reconcileTransferCheckouts
 */

import crypto from 'crypto';
import { Prisma } from '@prisma/client';

jest.mock('@/config', () => ({
  config: {
    payment: {
      provider: 'paystack',
      ninePsb: {
        baseUrl: 'https://baastest.9psb.com.ng',
        publicKey: 'PUBLIC',
        privateKey: 'PRIVATE',
        notificationUsername: '9psb',
        notificationPassword: 'notify-secret',
        transferPaymentsEnabled: true,
        accountExpiryHours: 2,
      },
    },
  },
}));

jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: {
    booking: { findUnique: jest.fn() },
    transferCheckout: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    transferInflow: {
      create: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
    },
  },
}));

jest.mock('@/lib/redis', () => ({
  rateLimit: { check: jest.fn().mockResolvedValue({ allowed: true, remaining: 9, resetIn: 600 }) },
}));

jest.mock('@/lib/sentry', () => ({ capturePaymentError: jest.fn() }));

jest.mock('@/lib/ninepsb', () => {
  const actual = jest.requireActual('@/lib/ninepsb');
  return {
    ...actual,
    ninePsb: { createDynamicAccount: jest.fn(), confirmPayment: jest.fn() },
  };
});

jest.mock('@/services/payment.service', () => ({
  alertAdmins: jest.fn().mockResolvedValue(undefined),
  applySuccessfulCharge: jest.fn(),
  formatPaymentResponse: jest.fn((payment) => ({ id: payment.id, status: payment.status })),
  getPayableBooking: jest.fn(),
  getPaymentWithDetails: jest.fn(),
  paymentSplit: jest.fn(() => ({ amountKobo: 1_500_000, commission: 1050, providerPayout: 13950 })),
  recordCheckout: jest.fn(),
  reportChargeOutcome: jest.fn().mockResolvedValue({ verified: true, message: 'Payment verified successfully' }),
}));

import prisma from '@/lib/prisma';
import { config } from '@/config';
import { rateLimit } from '@/lib/redis';
import { ninePsb, NinePsbRequestError } from '@/lib/ninepsb';
import {
  alertAdmins,
  applySuccessfulCharge,
  getPayableBooking,
  getPaymentWithDetails,
  recordCheckout,
  reportChargeOutcome,
} from '@/services/payment.service';
import {
  checkTransferPayment,
  handleTransferNotification,
  processTransferPayment,
  reconcileTransferCheckouts,
  startTransferPayment,
} from '@/services/transfer-payment.service';

const db = prisma as unknown as {
  booking: { findUnique: jest.Mock };
  transferCheckout: Record<string, jest.Mock>;
  transferInflow: Record<string, jest.Mock>;
};
const createAccount = ninePsb.createDynamicAccount as jest.Mock;
const confirm = ninePsb.confirmPayment as jest.Mock;
const apply = applySuccessfulCharge as jest.Mock;
const ninePsbConfig = config.payment.ninePsb as { transferPaymentsEnabled: boolean };
const paymentConfig = config.payment as unknown as { provider: string };

const BOOKING_ID = '66e2b4c1f0a9d83b5c7e1a2f';
const PAYMENT_ID = '66e2b4c1f0a9d83b5c7e1a30';

const booking = {
  id: BOOKING_ID,
  userId: 'customer-1',
  service: { name: 'Deep cleaning' },
  payment: { id: PAYMENT_ID, status: 'PENDING', transactionRef: 'EKTOLD', transactionRefs: ['EKTOLD'] },
};

const checkout = (overrides: Record<string, unknown> = {}) => ({
  id: 'checkout-1',
  paymentId: PAYMENT_ID,
  bookingId: BOOKING_ID,
  reference: 'EKTOLD',
  accountNumber: '5036610010',
  accountName: 'EASYKONNECT/Easykonnet Booking 5C7E1A2F',
  bankName: '9PSB (9 Payment Service Bank)',
  amount: 15000,
  expiresAt: new Date(Date.now() + 90 * 60_000),
  status: 'OPEN',
  paidSessionId: null,
  ...overrides,
});

const transfer = (overrides: { sessionid?: string; amount?: number; reference?: string; number?: string } = {}) => ({
  code: '00',
  transaction: {
    reference: overrides.reference ?? 'EKTOLD',
    sessionid: overrides.sessionid ?? '100004241127100000000000000001',
    date: '2026-11-27T10:05:00+01:00',
  },
  order: { amount: overrides.amount ?? 15000, currency: 'NGN' },
  customer: {
    account: {
      number: overrides.number ?? '5036610010',
      sendername: 'ADA OBI',
      senderaccountnumber: '0123456789',
      senderbankcode: '000013',
      senderbankname: 'GTBank',
    },
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  ninePsbConfig.transferPaymentsEnabled = true;
  (getPayableBooking as jest.Mock).mockResolvedValue(booking);
  (getPaymentWithDetails as jest.Mock).mockResolvedValue({
    id: PAYMENT_ID,
    bookingId: BOOKING_ID,
    status: 'PENDING',
    booking: { userId: 'customer-1', service: { name: 'Deep cleaning' } },
  });
  db.transferInflow.create.mockImplementation(async ({ data }) => ({ ...data, outcome: null, paymentId: null }));
  db.transferInflow.update.mockResolvedValue({});
  db.transferCheckout.update.mockResolvedValue({});
});

// ==================
// startTransferPayment
// ==================

describe('startTransferPayment', () => {
  it('is refused while bank transfer payments are switched off', async () => {
    ninePsbConfig.transferPaymentsEnabled = false;

    await expect(startTransferPayment('customer-1', BOOKING_ID)).rejects.toMatchObject({
      extensions: { code: 'TRANSFER_PAYMENT_DISABLED' },
    });
    expect(getPayableBooking).not.toHaveBeenCalled();
  });

  it('is allowed in 9PSB mode even with bank transfer payments switched off', async () => {
    ninePsbConfig.transferPaymentsEnabled = false;
    paymentConfig.provider = '9psb';
    db.transferCheckout.findFirst.mockResolvedValue(checkout());

    await expect(startTransferPayment('customer-1', BOOKING_ID)).resolves.toMatchObject({
      reference: 'EKTOLD',
      status: 'OPEN',
    });
    expect(getPayableBooking).toHaveBeenCalled();
  });

  it('returns the open account again instead of issuing another', async () => {
    db.transferCheckout.findFirst.mockResolvedValue(checkout());

    const result = await startTransferPayment('customer-1', BOOKING_ID);

    expect(result).toMatchObject({ reference: 'EKTOLD', accountNumber: '5036610010', amount: 15000, status: 'OPEN' });
    expect(createAccount).not.toHaveBeenCalled();
  });

  it('issues a one-time account for the booking amount and records it on the payment', async () => {
    db.transferCheckout.findFirst.mockResolvedValue(null);
    createAccount.mockResolvedValue({
      code: '00',
      customer: {
        account: {
          number: '5036610099',
          name: 'EASYKONNECT/Easykonnet Booking 5C7E1A2F',
          expiry: { hours: 2, date: '2026-11-27T12:00:00+01:00' },
        },
      },
    });
    (recordCheckout as jest.Mock).mockResolvedValue({ id: PAYMENT_ID, status: 'PENDING' });
    db.transferCheckout.create.mockImplementation(async ({ data }) => ({ ...data, status: 'OPEN' }));

    const result = await startTransferPayment('customer-1', BOOKING_ID);

    const request = createAccount.mock.calls[0][0];
    expect(request).toMatchObject({ amount: 15000, expiryHours: 2, accountName: 'Easykonnet Booking 5C7E1A2F' });
    expect(request.reference).toMatch(/^EKT[A-Z0-9]+$/);
    expect(recordCheckout).toHaveBeenCalledWith(BOOKING_ID, booking.payment, request.reference, {
      amount: 15000,
      commission: 1050,
      providerPayout: 13950,
    });
    expect(result).toMatchObject({
      accountNumber: '5036610099',
      accountName: 'EASYKONNECT/Easykonnet Booking 5C7E1A2F',
      expiresAt: '2026-11-27T11:00:00.000Z',
      amount: 15000,
    });
  });

  it.each([
    ['9PSB cannot be reached', () => createAccount.mockRejectedValue(new NinePsbRequestError('timeout'))],
    ['9PSB declines', () => createAccount.mockResolvedValue({ code: '47', message: 'reference number must be unique.' })],
  ])('saves nothing when %s', async (_label, fail) => {
    db.transferCheckout.findFirst.mockResolvedValue(null);
    fail();

    await expect(startTransferPayment('customer-1', BOOKING_ID)).rejects.toMatchObject({
      extensions: { code: 'TRANSFER_PAYMENT_UNAVAILABLE' },
    });
    expect(recordCheckout).not.toHaveBeenCalled();
    expect(db.transferCheckout.create).not.toHaveBeenCalled();
  });
});

// ==================
// processTransferPayment
// ==================

describe('processTransferPayment', () => {
  it('applies the first transfer into an account to the booking under the account reference', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.transferCheckout.updateMany.mockResolvedValue({ count: 1 });
    apply.mockResolvedValue({ kind: 'completed' });

    const result = await processTransferPayment(transfer());

    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ id: PAYMENT_ID }), 'EKTOLD', {
      amountKobo: 1_500_000,
      paidAt: new Date('2026-11-27T09:05:00Z'),
      channel: 'bank_transfer',
      feeNaira: 0,
    });
    expect(reportChargeOutcome).toHaveBeenCalledWith(expect.anything(), { kind: 'completed' }, 1_500_000);
    expect(db.transferInflow.update).toHaveBeenCalledWith({
      where: { sessionId: '100004241127100000000000000001' },
      data: { outcome: 'APPLIED', paymentId: PAYMENT_ID },
    });
    expect(result.outcome).toBe('APPLIED');
  });

  it('does nothing for a transfer it already finished', async () => {
    db.transferInflow.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '5.22.0' })
    );
    db.transferInflow.findUniqueOrThrow.mockResolvedValue({ outcome: 'APPLIED', paymentId: PAYMENT_ID });

    const result = await processTransferPayment(transfer());

    expect(result).toEqual({ outcome: 'APPLIED', paymentId: PAYMENT_ID });
    expect(apply).not.toHaveBeenCalled();
    expect(reportChargeOutcome).not.toHaveBeenCalled();
  });

  it('finishes a transfer an earlier attempt recorded but did not finish', async () => {
    db.transferInflow.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '5.22.0' })
    );
    db.transferInflow.findUniqueOrThrow.mockResolvedValue({ outcome: null, paymentId: null });
    db.transferCheckout.findUnique.mockResolvedValue(
      checkout({ status: 'PAID', paidSessionId: '100004241127100000000000000001' })
    );
    db.transferCheckout.updateMany.mockResolvedValue({ count: 0 });
    apply.mockResolvedValue({ kind: 'already' });

    const result = await processTransferPayment(transfer());

    // Still under the account reference, so it isn't taken for a second payment
    expect(apply.mock.calls[0][1]).toBe('EKTOLD');
    expect(result.outcome).toBe('ALREADY_APPLIED');
  });

  it('keeps a second transfer into a paid account apart, so it reaches the wallet', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(
      checkout({ status: 'PAID', paidSessionId: '100004241127100000000000000001' })
    );
    db.transferCheckout.updateMany.mockResolvedValue({ count: 0 });
    apply.mockResolvedValue({ kind: 'duplicate', creditedNow: true });

    const result = await processTransferPayment(transfer({ sessionid: '100004241127100000000000000002' }));

    expect(apply.mock.calls[0][1]).toBe('EKTOLD_100004241127100000000000000002');
    expect(result.outcome).toBe('CREDITED_TO_WALLET');
  });

  it('claims the account only if nobody has, including accounts saved without the field', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.transferCheckout.updateMany.mockResolvedValue({ count: 1 });
    apply.mockResolvedValue({ kind: 'completed' });

    await processTransferPayment(transfer());

    expect(db.transferCheckout.updateMany).toHaveBeenCalledWith({
      where: { id: 'checkout-1', OR: [{ paidSessionId: null }, { paidSessionId: { isSet: false } }] },
      data: expect.objectContaining({ paidSessionId: '100004241127100000000000000001' }),
    });
    expect(db.transferCheckout.update).toHaveBeenCalledWith({ where: { id: 'checkout-1' }, data: { status: 'PAID' } });
  });

  it('pays the booking when the same transfer claimed the account a moment before', async () => {
    // Read before the claim: unclaimed. Read after the failed claim: claimed by this transfer.
    db.transferCheckout.findUnique
      .mockResolvedValueOnce(checkout())
      .mockResolvedValueOnce(checkout({ paidSessionId: '100004241127100000000000000001' }));
    db.transferCheckout.updateMany.mockResolvedValue({ count: 0 });
    apply.mockResolvedValue({ kind: 'already' });

    await processTransferPayment(transfer());

    expect(apply.mock.calls[0][1]).toBe('EKTOLD');
  });

  it('leaves the account open for the background check when applying fails', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.transferCheckout.updateMany.mockResolvedValue({ count: 1 });
    apply.mockRejectedValue(new Error('write conflict'));

    await expect(processTransferPayment(transfer())).rejects.toThrow('write conflict');

    expect(db.transferCheckout.update).not.toHaveBeenCalled();
    expect(db.transferInflow.update).not.toHaveBeenCalled();
  });

  it('reads an amount sent as text', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.transferCheckout.updateMany.mockResolvedValue({ count: 1 });
    apply.mockResolvedValue({ kind: 'completed' });
    const record = transfer();

    await processTransferPayment({ ...record, order: { amount: '15000.00' as unknown as number } });

    expect(apply.mock.calls[0][2].amountKobo).toBe(1_500_000);
  });

  it('does not apply a transfer for the wrong amount, and tells admins', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());

    const result = await processTransferPayment(transfer({ amount: 14000 }));

    expect(result.outcome).toBe('AMOUNT_MISMATCH');
    expect(apply).not.toHaveBeenCalled();
    expect(alertAdmins).toHaveBeenCalledWith('Bank transfer for the wrong amount', expect.any(String), expect.any(Object));
  });

  it.each([
    ['a reference we never issued', () => db.transferCheckout.findUnique.mockResolvedValue(null), transfer()],
    [
      'an account number that is not the one issued',
      () => db.transferCheckout.findUnique.mockResolvedValue(checkout()),
      transfer({ number: '5036610077' }),
    ],
  ])('records a transfer with %s as unmatched and tells admins', async (_label, arrange, record) => {
    arrange();

    const result = await processTransferPayment(record);

    expect(result.outcome).toBe('UNMATCHED');
    expect(apply).not.toHaveBeenCalled();
    expect(alertAdmins).toHaveBeenCalledWith('Bank transfer received for no booking', expect.any(String), expect.any(Object));
  });
});

// ==================
// handleTransferNotification
// ==================

describe('handleTransferNotification', () => {
  const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString('base64')}`;
  const hashFor = (amount: string) =>
    crypto.createHash('sha512').update(`notify-secret0123456789000013${'5036610010'}${amount}`).digest('hex').toUpperCase();

  const payload = (hash = hashFor('15000.00')) => JSON.stringify({ ...transfer(), hash });

  beforeEach(() => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.transferCheckout.updateMany.mockResolvedValue({ count: 1 });
    apply.mockResolvedValue({ kind: 'completed' });
  });

  it.each([
    ['no credentials', null],
    ['the wrong password', basic('9psb:guess')],
    ['the wrong scheme', 'Bearer notify-secret'],
  ])('rejects a notification with %s', async (_label, authorization) => {
    expect(await handleTransferNotification(payload(), authorization)).toBe('unauthorized');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('rejects a notification whose hash does not match', async () => {
    expect(await handleTransferNotification(payload(hashFor('1500.00')), basic('9psb:notify-secret'))).toBe(
      'unauthorized'
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it('applies what 9PSB confirms, not what the notification says', async () => {
    confirm.mockResolvedValue({ code: '00', transactions: [transfer()] });

    expect(await handleTransferNotification(payload(), basic('9psb:notify-secret'))).toBe('processed');
    expect(confirm).toHaveBeenCalledWith({
      accountNumber: '5036610010',
      sessionId: '100004241127100000000000000001',
      amount: 15000,
    });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['9PSB cannot find it yet', { code: '47', transactions: [] }],
    ['9PSB returns a different transfer', { code: '00', transactions: [transfer({ sessionid: 'OTHER' })] }],
  ])('asks for the notification again when %s', async (_label, answer) => {
    confirm.mockResolvedValue(answer);

    expect(await handleTransferNotification(payload(), basic('9psb:notify-secret'))).toBe('retry');
    expect(apply).not.toHaveBeenCalled();
  });
});

// ==================
// checkTransferPayment and reconcileTransferCheckouts
// ==================

describe('checkTransferPayment', () => {
  it('only lets the customer who booked check', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.booking.findUnique.mockResolvedValue({ userId: 'someone-else' });

    await expect(checkTransferPayment({ userId: 'customer-1', role: 'SERVICE_USER' }, 'EKTOLD')).rejects.toMatchObject({
      extensions: { code: 'PAYMENT_NOT_FOUND' },
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('is limited per customer', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.booking.findUnique.mockResolvedValue({ userId: 'customer-1' });
    (rateLimit.check as jest.Mock).mockResolvedValueOnce({ allowed: false, remaining: 0, resetIn: 300 });

    await expect(checkTransferPayment({ userId: 'customer-1', role: 'SERVICE_USER' }, 'EKTOLD')).rejects.toMatchObject({
      extensions: { code: 'RATE_LIMIT_EXCEEDED' },
    });
  });

  it('applies a transfer 9PSB has and reports the booking paid', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.booking.findUnique.mockResolvedValue({ userId: 'customer-1' });
    confirm.mockResolvedValue({ code: '00', transactions: [transfer()] });
    db.transferCheckout.updateMany.mockResolvedValue({ count: 1 });
    apply.mockResolvedValue({ kind: 'completed' });
    db.transferCheckout.findUniqueOrThrow.mockResolvedValue(checkout({ status: 'PAID' }));

    const result = await checkTransferPayment({ userId: 'customer-1', role: 'SERVICE_USER' }, 'EKTOLD');

    expect(confirm).toHaveBeenCalledWith({ accountNumber: '5036610010', reference: 'EKTOLD' });
    expect(result).toMatchObject({ paid: true, status: 'PAID', message: 'Payment received' });
  });

  it('says so when nothing has arrived yet', async () => {
    db.transferCheckout.findUnique.mockResolvedValue(checkout());
    db.booking.findUnique.mockResolvedValue({ userId: 'customer-1' });
    confirm.mockResolvedValue({ code: '47', transactions: [], message: 'Transaction not found' });
    db.transferCheckout.findUniqueOrThrow.mockResolvedValue(checkout());

    const result = await checkTransferPayment({ userId: 'customer-1', role: 'SERVICE_USER' }, 'EKTOLD');

    expect(result.paid).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('reconcileTransferCheckouts', () => {
  it('checks open accounts, carries on past a failed check and expires old ones', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    db.transferCheckout.findMany.mockResolvedValue([
      checkout({ id: 'a', reference: 'EKTA' }),
      checkout({ id: 'b', reference: 'EKTB' }),
    ]);
    confirm
      .mockRejectedValueOnce(new NinePsbRequestError('timeout'))
      .mockResolvedValueOnce({ code: '00', transactions: [transfer({ reference: 'EKTB' })] });
    db.transferCheckout.findUnique.mockResolvedValue(checkout({ id: 'b', reference: 'EKTB' }));
    db.transferCheckout.updateMany
      .mockResolvedValueOnce({ count: 1 }) // the claim
      .mockResolvedValueOnce({ count: 3 }); // expiring
    apply.mockResolvedValue({ kind: 'completed' });

    const result = await reconcileTransferCheckouts();

    expect(result).toEqual({ checked: 2, applied: 1, failed: 1, expired: 3 });
    expect(db.transferCheckout.updateMany).toHaveBeenLastCalledWith({
      where: { status: 'OPEN', expiresAt: { lte: expect.any(Date) } },
      data: { status: 'EXPIRED' },
    });
  });
});
