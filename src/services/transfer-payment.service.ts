/**
 * Bank transfer payments through 9PSB
 *
 * A customer pays a booking by transferring into a one-time 9PSB account that
 * accepts exactly the booking amount for a few hours (NINEPSB_ACCOUNT_EXPIRY_HOURS).
 * A payment counts only once 9PSB confirms it, and is then applied to the
 * booking the same way as a Paystack charge (payment.service):
 *
 * 1. startTransferPayment issues the account (or returns the open one)
 * 2. 9PSB posts a notification when money arrives (handleTransferNotification).
 *    The customer can also ask us to check (checkTransferPayment), and a
 *    background job checks open accounts, since 9PSB stops after 5 attempts.
 * 3. processTransferPayment records the transfer once per 9PSB session id and
 *    applies it: the first payment into an account pays the booking; a later
 *    one, or one for a booking that can no longer be paid, goes to the
 *    customer's wallet like any other unapplied charge.
 */

import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { GraphQLError } from 'graphql';
import prisma from '@/lib/prisma';
import { config } from '@/config';
import { rateLimit } from '@/lib/redis';
import { capturePaymentError } from '@/lib/sentry';
import { koboToNaira, nairaToKobo } from '@/lib/paystack';
import {
  ninePsb,
  isValidNotificationHash,
  NinePsbRequestError,
  NINEPSB_SUCCESS,
  NINEPSB_NOT_FOUND,
  type PaymentNotification,
  type VirtualAccountRecord,
} from '@/lib/ninepsb';
import { UserRole } from '@/constants';
import { usesNinePsb } from '@/lib/payment-provider';
import {
  alertAdmins,
  applySuccessfulCharge,
  formatPaymentResponse,
  getPayableBooking,
  getPaymentWithDetails,
  paymentSplit,
  recordCheckout,
  reportChargeOutcome,
  type ChargeOutcome,
} from '@/services/payment.service';

// ==========================================
// Constants
// ==========================================

const BANK_NAME = '9PSB (9 Payment Service Bank)';

// An open account is handed out again only while this much time is left on it
const REUSE_MIN_REMAINING_MS = 15 * 60_000;

// Payments can arrive after an account expires; keep checking it this long
const LATE_PAYMENT_WINDOW_MS = 24 * 60 * 60_000;

// The background check skips accounts checked more recently than this
const RECHECK_AFTER_MS = 5 * 60_000;
const RECONCILE_BATCH = 50;

// "I've paid" checks a customer can ask for
const CHECK_LIMIT = 10;
const CHECK_WINDOW_SECONDS = 10 * 60;

export const InflowOutcome = {
  APPLIED: 'APPLIED',
  ALREADY_APPLIED: 'ALREADY_APPLIED',
  CREDITED_TO_WALLET: 'CREDITED_TO_WALLET',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  UNMATCHED: 'UNMATCHED',
} as const;

type InflowOutcome = (typeof InflowOutcome)[keyof typeof InflowOutcome];

const outcomeFor = (outcome: ChargeOutcome): InflowOutcome =>
  outcome.kind === 'completed'
    ? InflowOutcome.APPLIED
    : outcome.kind === 'already'
      ? InflowOutcome.ALREADY_APPLIED
      : InflowOutcome.CREDITED_TO_WALLET;

// ==========================================
// Helpers
// ==========================================

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Letters and digits only, since 9PSB doesn't document what it accepts */
const newReference = () =>
  `EKT${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

const unavailable = () =>
  new GraphQLError('Bank transfer payment is unavailable right now. Please try again shortly.', {
    extensions: { code: 'TRANSFER_PAYMENT_UNAVAILABLE' },
  });

const formatCheckout = (checkout: {
  reference: string;
  accountNumber: string;
  accountName: string;
  bankName: string;
  amount: number;
  expiresAt: Date;
  status: string;
}) => ({
  reference: checkout.reference,
  accountNumber: checkout.accountNumber,
  accountName: checkout.accountName,
  bankName: checkout.bankName,
  amount: checkout.amount,
  expiresAt: checkout.expiresAt.toISOString(),
  status: checkout.status,
});

// ==========================================
// Issuing an account
// ==========================================

/**
 * Give the customer a one-time account to pay their booking into. While one
 * for the same amount has at least 15 minutes left it's returned again, so
 * opening the payment screen twice shows the same account.
 */
export const startTransferPayment = async (userId: string, bookingId: string) => {
  // On with the switch to 9PSB, or on its own for testing before it
  if (!config.payment.ninePsb.transferPaymentsEnabled && !usesNinePsb()) {
    throw new GraphQLError('Bank transfer payment is not available yet.', {
      extensions: { code: 'TRANSFER_PAYMENT_DISABLED' },
    });
  }

  const booking = await getPayableBooking(userId, bookingId);
  const { amountKobo, commission, providerPayout } = paymentSplit(booking);
  const amount = koboToNaira(amountKobo);

  const open = await prisma.transferCheckout.findFirst({
    where: {
      bookingId,
      status: 'OPEN',
      amount,
      expiresAt: { gt: new Date(Date.now() + REUSE_MIN_REMAINING_MS) },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (open && booking.payment?.transactionRefs.includes(open.reference)) {
    return { payment: formatPaymentResponse(booking.payment), ...formatCheckout(open) };
  }

  const reference = newReference();
  const accountName = `Easykonnet Booking ${booking.id.slice(-8).toUpperCase()}`;
  const expiryHours = config.payment.ninePsb.accountExpiryHours;

  let account: VirtualAccountRecord;
  try {
    account = await ninePsb.createDynamicAccount({
      reference,
      amount,
      description: `Easykonnet booking ${booking.id.slice(-8).toUpperCase()}: ${booking.service.name}`.slice(0, 100),
      accountName,
      expiryHours,
    });
  } catch (error) {
    if (!(error instanceof NinePsbRequestError)) throw error;
    capturePaymentError(error, { bookingId, amount, userId, transactionRef: reference, provider: '9psb' });
    throw unavailable();
  }

  const accountNumber = account.customer?.account?.number;
  if (account.code !== NINEPSB_SUCCESS || !accountNumber) {
    capturePaymentError(new Error(`9PSB declined to create an account: ${account.code} ${account.message}`), {
      bookingId,
      amount,
      userId,
      transactionRef: reference,
      provider: '9psb',
    });
    throw unavailable();
  }

  const expiryDate = account.customer?.account?.expiry?.date;
  const expiresAt =
    expiryDate && !Number.isNaN(Date.parse(expiryDate))
      ? new Date(expiryDate)
      : new Date(Date.now() + expiryHours * 60 * 60_000);

  const payment = await recordCheckout(booking.id, booking.payment, reference, {
    amount,
    commission,
    providerPayout,
  });

  const checkout = await prisma.transferCheckout.create({
    data: {
      paymentId: payment.id,
      bookingId: booking.id,
      reference,
      // 9PSB shows the payer its own prefix before our name; keep what it returned
      accountName: account.customer?.account?.name || accountName,
      accountNumber,
      bankName: BANK_NAME,
      amount,
      expiresAt,
      paidSessionId: null,
    },
  });

  return { payment: formatPaymentResponse(payment), ...formatCheckout(checkout) };
};

// ==========================================
// Applying a payment
// ==========================================

interface ProcessedTransfer {
  outcome: InflowOutcome;
  paymentId: string | null;
  // Set when the transfer was applied by this call, for the caller to show
  result?: Awaited<ReturnType<typeof reportChargeOutcome>>;
}

/**
 * Record and apply a transfer 9PSB has confirmed. Safe to call again for the
 * same transfer: it's applied once, keyed by 9PSB's session id.
 */
export const processTransferPayment = async (record: VirtualAccountRecord): Promise<ProcessedTransfer> => {
  const sessionId = record.transaction?.sessionid?.trim();
  const reference = record.transaction?.reference?.trim() || null;
  const sender = record.customer?.account;
  const accountNumber = sender?.number;
  const amount = Number(record.order?.amount);

  if (!sessionId || !accountNumber || !Number.isFinite(amount) || amount <= 0) {
    throw new Error('9PSB payment record is missing its session id, account number or amount');
  }

  const paidAt = record.transaction?.date && !Number.isNaN(Date.parse(record.transaction.date))
    ? new Date(record.transaction.date)
    : new Date();

  let inflow;
  try {
    inflow = await prisma.transferInflow.create({
      data: {
        sessionId,
        reference,
        accountNumber,
        amount,
        senderName: sender?.sendername ?? null,
        senderAccount: sender?.senderaccountnumber ?? null,
        senderBankName: sender?.senderbankname ?? null,
        paidAt,
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    inflow = await prisma.transferInflow.findUniqueOrThrow({ where: { sessionId } });
  }

  // Finished earlier (a repeated notification, or the check job got there first)
  if (inflow.outcome) {
    return { outcome: inflow.outcome as InflowOutcome, paymentId: inflow.paymentId };
  }

  const finish = async (outcome: InflowOutcome, paymentId: string | null) => {
    await prisma.transferInflow.update({ where: { sessionId }, data: { outcome, paymentId } });
    return { outcome, paymentId };
  };

  const checkout = reference
    ? await prisma.transferCheckout.findUnique({ where: { reference } })
    : null;

  if (!checkout || checkout.accountNumber !== accountNumber) {
    await alertAdmins(
      'Bank transfer received for no booking',
      `9PSB reported ₦${amount.toLocaleString()} into account ${accountNumber} that matches no booking payment. Refund it from the 9PSB dashboard or apply it by hand.`,
      { sessionId, reference, accountNumber, amount }
    );
    return finish(InflowOutcome.UNMATCHED, null);
  }

  if (nairaToKobo(amount) !== nairaToKobo(checkout.amount)) {
    await alertAdmins(
      'Bank transfer for the wrong amount',
      `9PSB reported ₦${amount.toLocaleString()} for a booking payment of ₦${checkout.amount.toLocaleString()} (reference ${checkout.reference}). It was not applied; refund it from the 9PSB dashboard.`,
      { sessionId, reference: checkout.reference, bookingId: checkout.bookingId, amount, expected: checkout.amount }
    );
    return finish(InflowOutcome.AMOUNT_MISMATCH, checkout.paymentId);
  }

  // The first transfer into the account claims it and pays the booking under
  // the account's reference. A later one is a second payment, kept apart.
  const { count: claimed } = await prisma.transferCheckout.updateMany({
    where: {
      id: checkout.id,
      OR: [{ paidSessionId: null }, { paidSessionId: { isSet: false } }],
    },
    data: { paidSessionId: sessionId, paidAt },
  });

  // Read again when the claim failed: the same transfer may have claimed it
  // a moment ago (a notification and a check at once)
  const claimedBy = claimed === 1
    ? sessionId
    : (await prisma.transferCheckout.findUnique({ where: { id: checkout.id } }))?.paidSessionId;
  const paysBooking = claimedBy === sessionId;
  const chargeRef = paysBooking ? checkout.reference : `${checkout.reference}_${sessionId}`;

  const payment = await getPaymentWithDetails(checkout.paymentId);
  const amountKobo = nairaToKobo(amount);
  const outcome = await applySuccessfulCharge(payment, chargeRef, {
    amountKobo,
    paidAt,
    channel: 'bank_transfer',
    feeNaira: 0,
  });

  // Marked paid only once applied, so the background check keeps looking at
  // an account whose payment failed part way
  if (paysBooking) {
    await prisma.transferCheckout.update({ where: { id: checkout.id }, data: { status: 'PAID' } });
  }

  const result = await reportChargeOutcome(payment, outcome, amountKobo);
  return { ...(await finish(outcomeFor(outcome), payment.id)), result };
};

/** Apply every successful payment 9PSB lists; returns how many were new */
const processConfirmed = async (transactions: VirtualAccountRecord[] = []) => {
  let applied = 0;
  for (const transaction of transactions) {
    if (transaction.code && transaction.code !== NINEPSB_SUCCESS) continue;
    const { result } = await processTransferPayment(transaction);
    if (result) applied += 1;
  }
  return applied;
};

// ==========================================
// Notifications from 9PSB
// ==========================================

export type NotificationResult = 'processed' | 'unauthorized' | 'retry';

const sameSecret = (received: string, expected: string) => {
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const hasValidBasicAuth = (authorization: string | null) => {
  const { notificationUsername, notificationPassword } = config.payment.ninePsb;
  if (!notificationUsername || !notificationPassword || !authorization?.startsWith('Basic ')) {
    return false;
  }

  const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
  return sameSecret(decoded, `${notificationUsername}:${notificationPassword}`);
};

/**
 * Handle a payment notification. Nothing in it is trusted: after the
 * credentials and hash check, the payment is looked up with 9PSB and that
 * answer is what gets applied. 'retry' asks 9PSB to send it again.
 */
export const handleTransferNotification = async (
  payload: string,
  authorization: string | null
): Promise<NotificationResult> => {
  if (!hasValidBasicAuth(authorization)) {
    return 'unauthorized';
  }

  let notification: PaymentNotification;
  try {
    notification = JSON.parse(payload) as PaymentNotification;
  } catch {
    return 'unauthorized';
  }

  if (!isValidNotificationHash(notification)) {
    return 'unauthorized';
  }

  const sessionId = notification.transaction?.sessionid;
  const accountNumber = notification.customer?.account?.number;
  const amount = Number(notification.order?.amount);

  if (!sessionId || !accountNumber || !Number.isFinite(amount)) {
    return 'unauthorized';
  }

  const confirmation = await ninePsb.confirmPayment({ accountNumber, sessionId, amount });
  const confirmed = (confirmation.transactions ?? []).filter(
    (transaction) => transaction.transaction?.sessionid === sessionId
  );

  // Not visible to 9PSB's own check yet; the next delivery or the background
  // check will find it
  if (confirmation.code !== NINEPSB_SUCCESS || confirmed.length === 0) {
    return 'retry';
  }

  await processConfirmed(confirmed);
  return 'processed';
};

// ==========================================
// Checking for payments
// ==========================================

/**
 * Look for payments into one account and apply them
 */
const checkCheckout = async (checkout: { id: string; reference: string; accountNumber: string }) => {
  const response = await ninePsb.confirmPayment({
    accountNumber: checkout.accountNumber,
    reference: checkout.reference,
  });

  await prisma.transferCheckout.update({
    where: { id: checkout.id },
    data: { lastCheckedAt: new Date() },
  });

  if (response.code === NINEPSB_NOT_FOUND) return 0;
  if (response.code !== NINEPSB_SUCCESS) {
    throw new NinePsbRequestError(`9PSB payment check failed: ${response.message}`, 200, response.code);
  }

  return processConfirmed(response.transactions);
};

/**
 * The customer says they've paid: check with 9PSB now instead of waiting for
 * the notification
 */
export const checkTransferPayment = async (
  requester: { userId: string; role: string },
  reference: string
) => {
  const checkout = await prisma.transferCheckout.findUnique({ where: { reference } });
  const isAdmin = requester.role === UserRole.ADMIN || requester.role === UserRole.SUPER_ADMIN;

  const booking = checkout
    ? await prisma.booking.findUnique({ where: { id: checkout.bookingId }, select: { userId: true } })
    : null;

  if (!checkout || (!isAdmin && booking?.userId !== requester.userId)) {
    throw new GraphQLError('Payment not found for this reference', {
      extensions: { code: 'PAYMENT_NOT_FOUND' },
    });
  }

  const limit = await rateLimit.check(`transfer_check:${requester.userId}`, CHECK_LIMIT, CHECK_WINDOW_SECONDS);
  if (!limit.allowed) {
    throw new GraphQLError('Please wait a few minutes before checking again.', {
      extensions: { code: 'RATE_LIMIT_EXCEEDED', resetIn: limit.resetIn },
    });
  }

  try {
    await checkCheckout(checkout);
  } catch (error) {
    if (!(error instanceof NinePsbRequestError)) throw error;
    capturePaymentError(error, { bookingId: checkout.bookingId, transactionRef: reference, provider: '9psb' });
    throw unavailable();
  }

  const [payment, current] = await Promise.all([
    getPaymentWithDetails(checkout.paymentId),
    prisma.transferCheckout.findUniqueOrThrow({ where: { id: checkout.id } }),
  ]);

  const paid = current.status === 'PAID';
  return {
    payment: formatPaymentResponse(payment),
    ...formatCheckout(current),
    paid,
    message: paid
      ? 'Payment received'
      : 'We haven’t received this transfer yet. Bank transfers usually arrive within a few minutes.',
  };
};

/**
 * Background job: check accounts still waiting for payment, including ones
 * that expired in the last day, since 9PSB stops notifying after 5 attempts.
 * Accounts past that window stop being checked.
 */
export const reconcileTransferCheckouts = async () => {
  const now = Date.now();

  const due = await prisma.transferCheckout.findMany({
    where: {
      status: 'OPEN',
      expiresAt: { gt: new Date(now - LATE_PAYMENT_WINDOW_MS) },
      OR: [
        { lastCheckedAt: null },
        { lastCheckedAt: { isSet: false } },
        { lastCheckedAt: { lt: new Date(now - RECHECK_AFTER_MS) } },
      ],
    },
    orderBy: { createdAt: 'asc' },
    take: RECONCILE_BATCH,
  });

  let applied = 0;
  let failed = 0;
  for (const checkout of due) {
    try {
      applied += await checkCheckout(checkout);
    } catch (error) {
      failed += 1;
      console.error(`9PSB payment check failed for ${checkout.reference}:`, error);
    }
  }

  const { count: expired } = await prisma.transferCheckout.updateMany({
    where: { status: 'OPEN', expiresAt: { lte: new Date(now - LATE_PAYMENT_WINDOW_MS) } },
    data: { status: 'EXPIRED' },
  });

  return { checked: due.length, applied, failed, expired };
};
