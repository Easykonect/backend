/**
 * Withdrawals sent through 9PSB (PAYMENT_PROVIDER=9psb): processing, the way
 * each answer is read, and the background check of unclear transfers
 */

jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: {
    withdrawal: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
    },
    wallet: { findUnique: jest.fn() },
    walletTransaction: { aggregate: jest.fn(), findUnique: jest.fn() },
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    serviceProvider: { findUnique: jest.fn() },
    providerBankAccount: { findFirst: jest.fn(), update: jest.fn() },
    scheduledPayout: { update: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/paystack', () => ({
  ...jest.requireActual('@/lib/paystack'),
  paystack: {
    initiateTransfer: jest.fn(),
    verifyTransfer: jest.fn(),
    fetchTransfer: jest.fn(),
    createTransferRecipient: jest.fn(),
  },
}));
jest.mock('@/lib/ninepsb', () => ({
  ...jest.requireActual('@/lib/ninepsb'),
  isNinePsbConfigured: jest.fn(),
  ninePsb: { transferFunds: jest.fn(), transferStatus: jest.fn() },
}));
jest.mock('@/lib/payment-provider', () => ({
  paymentProvider: jest.fn(),
  usesNinePsb: jest.fn(),
}));
jest.mock('@/services/bank.service', () => ({ nipBankCodeForAccount: jest.fn() }));
jest.mock('@/config', () => {
  const actual = jest.requireActual('@/config');
  return {
    ...actual,
    config: {
      ...actual.config,
      payment: {
        ...actual.config.payment,
        ninePsb: { ...actual.config.payment.ninePsb, settlementAccountNumber: '1100076684' },
      },
    },
  };
});
jest.mock('@/lib/redis', () => ({ __esModule: true, default: { getInstance: jest.fn() } }));
jest.mock('@/lib/sentry', () => ({ captureException: jest.fn(), captureWalletError: jest.fn() }));
jest.mock('@/services/audit.service', () => ({ createAuditLog: jest.fn() }));
jest.mock('@/services/notification.service', () => ({
  createNotification: jest.fn(),
  createBulkNotifications: jest.fn(),
}));
jest.mock('@/services/push.service', () => ({ sendPushToUser: jest.fn() }));

import type { Withdrawal } from '@prisma/client';
import prisma from '@/lib/prisma';
import { config } from '@/config';
import { paystack, PaystackRequestError } from '@/lib/paystack';
import { isNinePsbConfigured, ninePsb } from '@/lib/ninepsb';
import { paymentProvider, usesNinePsb } from '@/lib/payment-provider';
import { captureException } from '@/lib/sentry';
import { createBulkNotifications } from '@/services/notification.service';
import { nipBankCodeForAccount } from '@/services/bank.service';
import { processWithdrawal, reconcileProcessingWithdrawals } from '@/services/withdrawal.service';

const WITHDRAWAL_ID = '66e2b4c1f0a9d83b5c7e1a24';
const WALLET_ID = '66e2b4c1f0a9d83b5c7e1a25';
const PROVIDER_ID = '66e2b4c1f0a9d83b5c7e1a26';
const USER_ID = '66e2b4c1f0a9d83b5c7e1a27';
const ADMIN_ID = '66e2b4c1f0a9d83b5c7e1a28';
const SUPER_ADMIN_ID = '66e2b4c1f0a9d83b5c7e1a29';

const NIP_CODE = '000013';
const NINEPSB_REFERENCE = `EKW${WITHDRAWAL_ID.toUpperCase()}0`;
const ATTEMPT_REFERENCE = `wdr_${WITHDRAWAL_ID}_0`;
const NET_NAIRA = 4950;

const admins = [{ id: ADMIN_ID }, { id: SUPER_ADMIN_ID }];
const activeAccount = { bannedAt: null, bannedUntil: null, restrictedAt: null, restrictedUntil: null };

const makeWithdrawal = (overrides: Partial<Withdrawal> = {}): Withdrawal => ({
  id: WITHDRAWAL_ID,
  walletId: WALLET_ID,
  providerId: PROVIDER_ID,
  amount: 500_000,
  fee: 5_000,
  netAmount: 495_000,
  status: 'PENDING',
  bankCode: '058',
  bankName: 'Guaranty Trust Bank',
  accountNumber: '0123456789',
  accountName: 'ADA OBI',
  transferCode: null,
  transferProvider: null,
  transferReference: 'wdr_req_3f9c2d7a1b8e4f6a9c0d2e5b7a1c3d4e',
  requestedAt: new Date(),
  processedAt: null,
  completedAt: null,
  failureReason: null,
  retryCount: 0,
  lastRetryAt: null,
  processedBy: null,
  scheduledPayoutId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

const processingRow = (overrides: Partial<Withdrawal> = {}) =>
  makeWithdrawal({
    status: 'PROCESSING',
    transferProvider: '9psb',
    transferReference: ATTEMPT_REFERENCE,
    processedAt: new Date(Date.now() - 15 * 60 * 1000),
    processedBy: ADMIN_ID,
    ...overrides,
  });

const makeWallet = (balance: number, isLocked: boolean) => ({
  id: WALLET_ID,
  userId: USER_ID,
  balance,
  pendingBalance: 0,
  currency: 'NGN',
  isLocked,
  lockedReason: isLocked ? 'Pending withdrawal' : null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const makeTx = () => ({
  withdrawal: {
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    create: jest.fn(),
  },
  wallet: {
    update: jest.fn().mockResolvedValue(makeWallet(600_000, true)),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUnique: jest.fn().mockResolvedValue(makeWallet(100_000, true)),
  },
  walletTransaction: {
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn(),
  },
});

type Tx = ReturnType<typeof makeTx>;
let tx: Tx;

const ledgerEntries = () =>
  (tx.walletTransaction.create.mock.calls as [{ data: Record<string, unknown> }][]).map(([args]) => args.data);

const ninePsbConfig = config.payment.ninePsb as { settlementAccountNumber: string };
const transferFunds = ninePsb.transferFunds as jest.Mock;
const transferStatus = ninePsb.transferStatus as jest.Mock;

const adminAlertTitles = () =>
  (createBulkNotifications as jest.Mock).mock.calls.map((call) => call[2] as string);

const alertedAboutFunds = () =>
  (captureException as jest.Mock).mock.calls.some(
    ([error]) => error instanceof Error && error.message === 'Easykonnet’s 9PSB account is short of funds'
  );

beforeEach(() => {
  jest.resetAllMocks();
  tx = makeTx();
  (prisma.$transaction as jest.Mock).mockImplementation(
    async (run: (client: Tx) => Promise<unknown>) => run(tx)
  );
  (prisma.walletTransaction.aggregate as jest.Mock).mockResolvedValue({ _sum: { amount: null } });
  (prisma.serviceProvider.findUnique as jest.Mock).mockResolvedValue({ id: PROVIDER_ID, userId: USER_ID });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(activeAccount);
  (prisma.user.findMany as jest.Mock).mockResolvedValue(admins);
  (paymentProvider as jest.Mock).mockReturnValue('9psb');
  (usesNinePsb as jest.Mock).mockReturnValue(true);
  (isNinePsbConfigured as jest.Mock).mockReturnValue(true);
  (nipBankCodeForAccount as jest.Mock).mockResolvedValue(NIP_CODE);
  ninePsbConfig.settlementAccountNumber = '1100076684';
});

describe('processWithdrawal through 9PSB', () => {
  beforeEach(() => {
    (prisma.withdrawal.findUnique as jest.Mock).mockResolvedValue({
      ...makeWithdrawal(),
      wallet: makeWallet(600_000, true),
    });
    (prisma.withdrawal.findUniqueOrThrow as jest.Mock).mockResolvedValue(processingRow());
    // What the reversal and the completion find
    tx.withdrawal.findUnique.mockResolvedValue(processingRow());
    (prisma.withdrawal.findFirst as jest.Mock).mockResolvedValue(processingRow());
  });

  const run = () => processWithdrawal(WITHDRAWAL_ID, ADMIN_ID, 'ADMIN');
  const nothingClaimedOrDebited = () => {
    expect(tx.withdrawal.updateMany).not.toHaveBeenCalled();
    expect(tx.wallet.updateMany).not.toHaveBeenCalled();
    expect(tx.walletTransaction.create).not.toHaveBeenCalled();
    expect(transferFunds).not.toHaveBeenCalled();
  };

  it('claims for 9PSB, debits the wallet, sends the net amount and completes the withdrawal', async () => {
    transferFunds.mockResolvedValue({
      code: '00',
      message: 'Success',
      transaction: { linkingreference: 'LNK123' },
    });

    await run();

    expect(tx.withdrawal.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: WITHDRAWAL_ID, status: 'PENDING', retryCount: 0 },
      data: expect.objectContaining({
        status: 'PROCESSING',
        transferReference: ATTEMPT_REFERENCE,
        transferProvider: '9psb',
      }),
    });
    expect(tx.wallet.updateMany).toHaveBeenCalledWith({
      where: { id: WALLET_ID, balance: { gte: 500_000 } },
      data: { balance: { decrement: 500_000 } },
    });
    expect(ledgerEntries()).toEqual([expect.objectContaining({ type: 'DEBIT', source: 'WITHDRAWAL' })]);
    expect(transferFunds).toHaveBeenCalledTimes(1);
    expect(transferFunds).toHaveBeenCalledWith(
      expect.objectContaining({
        reference: NINEPSB_REFERENCE,
        amount: NET_NAIRA,
        bankCode: NIP_CODE,
        accountNumber: '0123456789',
        accountName: 'ADA OBI',
      })
    );
    expect(NINEPSB_REFERENCE.length).toBeLessThanOrEqual(30);
    expect(paystack.initiateTransfer).not.toHaveBeenCalled();
    expect(paystack.createTransferRecipient).not.toHaveBeenCalled();

    expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: WITHDRAWAL_ID, transferReference: ATTEMPT_REFERENCE },
      data: { transferCode: 'LNK123' },
    });
    expect(tx.withdrawal.updateMany).toHaveBeenLastCalledWith({
      where: { id: WITHDRAWAL_ID, status: 'PROCESSING' },
      data: expect.objectContaining({ status: 'COMPLETED' }),
    });
  });

  it('stores no transfer code when 9PSB sends no linking reference', async () => {
    transferFunds.mockResolvedValue({ code: '00', message: 'Success' });

    await run();

    expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: WITHDRAWAL_ID, transferReference: ATTEMPT_REFERENCE },
      data: { transferCode: null },
    });
  });

  it('throws PAYOUT_NOT_CONFIGURED before claiming or debiting when 9PSB is not configured', async () => {
    (isNinePsbConfigured as jest.Mock).mockReturnValue(false);

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'PAYOUT_NOT_CONFIGURED' } });

    nothingClaimedOrDebited();
  });

  it('throws PAYOUT_NOT_CONFIGURED when the settlement account number is empty', async () => {
    ninePsbConfig.settlementAccountNumber = '';

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'PAYOUT_NOT_CONFIGURED' } });

    nothingClaimedOrDebited();
  });

  it('throws BANK_NOT_SUPPORTED before claiming or debiting when the bank is not found', async () => {
    (nipBankCodeForAccount as jest.Mock).mockResolvedValue(null);

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'BANK_NOT_SUPPORTED' } });

    nothingClaimedOrDebited();
  });

  it('throws PAYOUT_UNAVAILABLE before claiming or debiting when the bank lookup fails', async () => {
    (nipBankCodeForAccount as jest.Mock).mockRejectedValue(new Error('9PSB down'));

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'PAYOUT_UNAVAILABLE' } });

    nothingClaimedOrDebited();
    expect(captureException).toHaveBeenCalled();
  });

  it('returns the money and puts the withdrawal back to pending when 9PSB refuses the transfer', async () => {
    transferFunds.mockResolvedValue({ code: '07', message: 'Invalid account' });

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'TRANSFER_FAILED' } });

    expect(tx.withdrawal.updateMany).toHaveBeenLastCalledWith({
      where: { id: WITHDRAWAL_ID, status: 'PROCESSING', retryCount: 0 },
      data: expect.objectContaining({
        status: 'PENDING',
        retryCount: 1,
        failureReason: expect.stringContaining('9PSB refused the transfer'),
      }),
    });
    expect(ledgerEntries()).toEqual([
      expect.objectContaining({ type: 'DEBIT', source: 'WITHDRAWAL' }),
      expect.objectContaining({ type: 'CREDIT', source: 'WITHDRAWAL_REVERSAL', amount: 500_000 }),
    ]);
    expect(alertedAboutFunds()).toBe(false);
  });

  it('also alerts the admins when 9PSB refuses for lack of funds', async () => {
    transferFunds.mockResolvedValue({ code: '51', message: 'Insufficient funds' });

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'TRANSFER_FAILED' } });

    expect(alertedAboutFunds()).toBe(true);
    expect(adminAlertTitles()).toContain('Easykonnet’s 9PSB account is short of funds');
    expect(ledgerEntries()).toEqual([
      expect.objectContaining({ type: 'DEBIT' }),
      expect.objectContaining({ type: 'CREDIT', source: 'WITHDRAWAL_REVERSAL' }),
    ]);
  });

  it('leaves the withdrawal processing, with no credit back, on an unclear answer', async () => {
    transferFunds.mockResolvedValue({ code: '97', message: 'Timeout' });

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'TRANSFER_UNCONFIRMED' } });

    expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: WITHDRAWAL_ID, status: 'PROCESSING', transferReference: ATTEMPT_REFERENCE },
      data: { failureReason: expect.stringMatching(/^Transfer status unknown/) },
    });
    expect(ledgerEntries()).toEqual([expect.objectContaining({ type: 'DEBIT' })]);
    expect(tx.withdrawal.updateMany).toHaveBeenCalledTimes(1);
  });

  it('keeps 9PSB’s own reference when the answer is unclear, so the transfer is never failed as unknown to 9PSB', async () => {
    // Seen on 9PSB's test system: code 96 with a linking reference
    transferFunds.mockResolvedValue({
      code: '96',
      message: 'System Malfunction',
      transaction: { linkingreference: '9PSB261201094549284842001' },
    });

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'TRANSFER_UNCONFIRMED' } });

    expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: WITHDRAWAL_ID, status: 'PROCESSING', transferReference: ATTEMPT_REFERENCE },
      data: {
        failureReason: 'Transfer status unknown: System Malfunction (code 96)',
        transferCode: '9PSB261201094549284842001',
      },
    });
    expect(ledgerEntries()).toEqual([expect.objectContaining({ type: 'DEBIT' })]);
  });

  it('leaves the withdrawal processing, with no credit back, when the request throws', async () => {
    transferFunds.mockRejectedValue(new Error('network down'));

    await expect(run()).rejects.toMatchObject({ extensions: { code: 'TRANSFER_UNCONFIRMED' } });

    expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: WITHDRAWAL_ID, status: 'PROCESSING', transferReference: ATTEMPT_REFERENCE },
      data: { failureReason: 'Transfer status unknown: network down' },
    });
    expect(ledgerEntries()).toEqual([expect.objectContaining({ type: 'DEBIT' })]);
    expect(tx.withdrawal.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('reconcileProcessingWithdrawals with 9PSB transfers', () => {
  const settle = (row: Withdrawal) => {
    (prisma.withdrawal.findMany as jest.Mock).mockResolvedValue([row]);
    (prisma.withdrawal.findFirst as jest.Mock).mockResolvedValue(row);
    tx.withdrawal.findUnique.mockResolvedValue(row);
    (prisma.withdrawal.findUniqueOrThrow as jest.Mock).mockResolvedValue(row);
  };
  const completed = () =>
    tx.withdrawal.updateMany.mock.calls.some(([args]) => args.data.status === 'COMPLETED');
  const failedBack = () =>
    tx.withdrawal.updateMany.mock.calls.some(([args]) => args.data.status === 'PENDING');

  it('checks the status under the 9PSB reference and completes when the amount matches', async () => {
    settle(processingRow());
    transferStatus.mockResolvedValue({ code: '00', order: { amount: NET_NAIRA } });

    await expect(reconcileProcessingWithdrawals()).resolves.toEqual({ checked: 1, settled: 1 });

    expect(transferStatus).toHaveBeenCalledWith(NINEPSB_REFERENCE);
    expect(completed()).toBe(true);
  });

  it('does not complete when the amount differs, and alerts the admins', async () => {
    settle(processingRow());
    transferStatus.mockResolvedValue({ code: '00', order: { amount: 1 } });

    await expect(reconcileProcessingWithdrawals()).resolves.toEqual({ checked: 1, settled: 0 });

    expect(completed()).toBe(false);
    expect(adminAlertTitles()).toContain('Withdrawal status unclear');
  });

  it('fails and credits back a transfer 9PSB never received', async () => {
    settle(processingRow({ transferCode: null }));
    transferStatus.mockResolvedValue({ code: '15' });

    await expect(reconcileProcessingWithdrawals()).resolves.toEqual({ checked: 1, settled: 1 });

    expect(failedBack()).toBe(true);
    expect(ledgerEntries()).toEqual([
      expect.objectContaining({ type: 'CREDIT', source: 'WITHDRAWAL_REVERSAL' }),
    ]);
  });

  it('does not fail a transfer 9PSB has no record of when it had accepted it, and alerts the admins', async () => {
    settle(processingRow({ transferCode: 'LNK123' }));
    transferStatus.mockResolvedValue({ code: '15' });

    await expect(reconcileProcessingWithdrawals()).resolves.toEqual({ checked: 1, settled: 0 });

    expect(failedBack()).toBe(false);
    expect(tx.walletTransaction.create).not.toHaveBeenCalled();
    expect(adminAlertTitles()).toContain('Withdrawal status unclear');
  });

  it('marks a transfer for a manual check once, and does not alert again on later runs', async () => {
    settle(processingRow({ transferCode: 'LNK123' }));
    transferStatus.mockResolvedValue({ code: '15' });

    await reconcileProcessingWithdrawals();

    expect(prisma.withdrawal.updateMany).toHaveBeenCalledWith({
      where: { id: WITHDRAWAL_ID, status: 'PROCESSING', transferReference: ATTEMPT_REFERENCE },
      data: { failureReason: expect.stringMatching(/^Needs a manual check in the 9PSB dashboard: /) },
    });
    expect(adminAlertTitles()).toEqual(['Withdrawal status unclear']);

    jest.clearAllMocks();
    settle(
      processingRow({
        transferCode: 'LNK123',
        failureReason: 'Needs a manual check in the 9PSB dashboard: already flagged',
      })
    );
    transferStatus.mockResolvedValue({ code: '15' });

    await expect(reconcileProcessingWithdrawals()).resolves.toEqual({ checked: 1, settled: 0 });

    expect(adminAlertTitles()).toEqual([]);
    expect(failedBack()).toBe(false);
  });

  it('changes nothing while 9PSB says the transfer is still in progress', async () => {
    settle(processingRow());
    transferStatus.mockResolvedValue({ code: '09' });

    await expect(reconcileProcessingWithdrawals()).resolves.toEqual({ checked: 1, settled: 0 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.walletTransaction.create).not.toHaveBeenCalled();
    expect(createBulkNotifications).not.toHaveBeenCalled();
  });

  it('does not check a Paystack transfer processed 15 minutes ago', async () => {
    settle(
      processingRow({ transferProvider: null, transferCode: 'TRF_1', transferReference: ATTEMPT_REFERENCE })
    );

    await reconcileProcessingWithdrawals();

    expect(paystack.fetchTransfer).not.toHaveBeenCalled();
    expect(paystack.verifyTransfer).not.toHaveBeenCalled();
    expect(transferStatus).not.toHaveBeenCalled();
  });

  it('checks a Paystack transfer processed 40 minutes ago with Paystack', async () => {
    settle(
      processingRow({
        transferProvider: null,
        transferCode: null,
        processedAt: new Date(Date.now() - 40 * 60 * 1000),
      })
    );
    (paystack.verifyTransfer as jest.Mock).mockRejectedValue(
      new PaystackRequestError('Paystack request failed: Transfer not found', 404)
    );

    await reconcileProcessingWithdrawals();

    expect(paystack.verifyTransfer).toHaveBeenCalledWith(ATTEMPT_REFERENCE);
    expect(transferStatus).not.toHaveBeenCalled();
  });
});
