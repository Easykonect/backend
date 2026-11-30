/**
 * 9PSB (9 Payment Service Bank) client
 *
 * Two 9PSB services, both signed in with the same key pair:
 * - Virtual accounts: one-time bank accounts a customer pays a booking into,
 *   and the check that confirms a payment arrived
 * - Fund transfer: the bank list and account-name enquiry
 *
 * 9PSB answers almost everything with HTTP 200 and puts the result in `code`:
 * "00" is success, "47" a validation error or "not found", "S1" bad
 * credentials, an expired token or an unauthorised IP. Callers read `code`.
 */

import crypto from 'crypto';
import { config } from '@/config';

// ==========================================
// Types
// ==========================================

export type NinePsbService = 'virtualAccount' | 'transfer';

interface Envelope {
  code?: string;
  message?: string;
}

interface AuthResponse extends Envelope {
  access_token?: string;
  expires_in?: number;
}

export interface VirtualAccountRecord extends Envelope {
  transaction?: {
    reference?: string | null;
    sessionid?: string | null;
    date?: string | null;
  };
  order?: {
    // A number in 9PSB's samples; read with Number() in case it comes as text
    amount?: number | string;
    currency?: string;
    description?: string | null;
    amounttype?: string;
  };
  customer?: {
    account?: {
      name?: string | null;
      number?: string | null;
      bank?: string | null;
      type?: string;
      expiry?: { hours?: number; date?: string | null } | null;
      senderbankcode?: string | null;
      senderbankname?: string | null;
      senderaccountnumber?: string | null;
      sendername?: string | null;
    };
  };
}

export interface ConfirmPaymentResponse extends Envelope {
  transactions?: VirtualAccountRecord[];
}

export interface NinePsbBank {
  BankCode: string;
  BankName: string;
  BankLongCode: string;
}

export interface BankListResponse extends Envelope {
  BankList?: NinePsbBank[];
}

export interface AccountEnquiryResponse extends Envelope {
  customer?: { account?: { number?: string; bank?: string; name?: string | null } };
}

/** A payment notification as 9PSB posts it to our endpoint */
export interface PaymentNotification extends VirtualAccountRecord {
  hash?: string;
}

// ==========================================
// Constants
// ==========================================

const SERVICE_PATHS: Record<NinePsbService, string> = {
  virtualAccount: '/iva-api/v1/merchant/virtualaccount',
  transfer: '/ipaymw-api/v1/merchant',
};

export const NINEPSB_SUCCESS = '00';
export const NINEPSB_NOT_FOUND = '47';
const INVALID_CREDENTIALS = 'S1';

// 9PSB's own bank code for accounts it holds, virtual accounts included
export const NINEPSB_BANK_CODE = '120001';

const REQUEST_TIMEOUT_MS = 30_000;

// Tokens last two hours; sign in again a little before that
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * A failed 9PSB call. `httpStatus` or `code` is set when 9PSB answered; both
 * are undefined when the outcome is unknown (timeout, network error, a reply
 * that isn't JSON), in which case the operation may still have gone through.
 */
export class NinePsbRequestError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'NinePsbRequestError';
  }
}

// ==========================================
// Helpers
// ==========================================

export const isNinePsbConfigured = (): boolean =>
  Boolean(config.payment.ninePsb.publicKey && config.payment.ninePsb.privateKey);

const serviceUrl = (service: NinePsbService, endpoint: string) =>
  `${config.payment.ninePsb.baseUrl}${SERVICE_PATHS[service]}${endpoint}`;

/** 9PSB formats every amount it hashes or compares with two decimals */
export const formatAmount = (naira: number): string => naira.toFixed(2);

const sha512Upper = (...parts: string[]) =>
  crypto.createHash('sha512').update(parts.join('')).digest('hex').toUpperCase();

const postJson = async <T extends Envelope>(
  url: string,
  body: Record<string, unknown>,
  token?: string
): Promise<T> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  let data: T;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    data = (await response.json()) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown error';
    throw new NinePsbRequestError(`9PSB request failed: ${reason}`);
  }

  if (!response.ok) {
    throw new NinePsbRequestError(
      `9PSB request failed: ${data?.message || `HTTP ${response.status}`}`,
      response.status,
      data?.code
    );
  }

  return data;
};

// ==========================================
// Sign-in
// ==========================================

const tokens = new Map<NinePsbService, { token: string; expiresAt: number }>();
const signIns = new Map<NinePsbService, Promise<string>>();

const signIn = async (service: NinePsbService): Promise<string> => {
  const { publicKey, privateKey } = config.payment.ninePsb;
  if (!publicKey || !privateKey) {
    throw new Error('9PSB is not configured. Set NINEPSB_PUBLIC_KEY and NINEPSB_PRIVATE_KEY.');
  }

  const data = await postJson<AuthResponse>(serviceUrl(service, '/authenticate'), {
    publickey: publicKey,
    privatekey: privateKey,
  });

  if (data.code !== NINEPSB_SUCCESS || !data.access_token) {
    throw new NinePsbRequestError(`9PSB sign-in failed: ${data.message || 'no token'}`, 200, data.code);
  }

  tokens.set(service, {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 7200) * 1000,
  });
  return data.access_token;
};

/** A valid token for the service, signing in at most once at a time */
const getToken = async (service: NinePsbService): Promise<string> => {
  const cached = tokens.get(service);
  if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
    return cached.token;
  }

  const pending = signIns.get(service);
  if (pending) return pending;

  const attempt = signIn(service).finally(() => signIns.delete(service));
  signIns.set(service, attempt);
  return attempt;
};

/** Forget saved tokens. For tests. */
export const resetNinePsbTokens = () => {
  tokens.clear();
  signIns.clear();
};

/**
 * Call a 9PSB endpoint with a token. A token 9PSB no longer accepts is
 * replaced once; a second rejection means our keys or IP aren't accepted.
 */
const request = async <T extends Envelope>(
  service: NinePsbService,
  endpoint: string,
  body: Record<string, unknown>
): Promise<T> => {
  const data = await postJson<T>(serviceUrl(service, endpoint), body, await getToken(service));
  if (data.code !== INVALID_CREDENTIALS) return data;

  tokens.delete(service);
  const retried = await postJson<T>(serviceUrl(service, endpoint), body, await getToken(service));
  if (retried.code === INVALID_CREDENTIALS) {
    throw new NinePsbRequestError(`9PSB rejected our credentials: ${retried.message}`, 200, retried.code);
  }
  return retried;
};

// ==========================================
// Virtual accounts
// ==========================================

export interface CreateDynamicAccountInput {
  /** Our unique reference; 9PSB refuses one it has seen before */
  reference: string;
  amount: number;
  description: string;
  /** Shown to the payer after 9PSB's prefix of our merchant name */
  accountName: string;
  expiryHours: number;
}

/**
 * Create a one-time account that accepts exactly `amount` naira until it expires
 */
export const createDynamicAccount = (input: CreateDynamicAccountInput) =>
  request<VirtualAccountRecord>('virtualAccount', '/create', {
    transaction: { reference: input.reference },
    order: {
      amount: Number(formatAmount(input.amount)),
      currency: 'NGN',
      description: input.description,
      country: 'NGA',
      amounttype: 'EXACT',
    },
    customer: {
      account: {
        name: input.accountName,
        type: 'DYNAMIC',
        expiry: { hours: input.expiryHours },
      },
    },
  });

/**
 * Payments received into an account, matched by our reference or 9PSB's
 * session id (up to the latest 10). Code 47 means none were found.
 */
export const confirmPayment = (input: {
  accountNumber: string;
  reference?: string;
  sessionId?: string;
  amount?: number;
}) =>
  request<ConfirmPaymentResponse>('virtualAccount', '/confirmpayment', {
    accountnumber: input.accountNumber,
    ...(input.reference ? { reference: input.reference } : {}),
    ...(input.sessionId ? { sessionid: input.sessionId } : {}),
    ...(input.amount !== undefined ? { amount: Number(formatAmount(input.amount)) } : {}),
  });

/**
 * Whether a payment notification is from 9PSB: the hash is the uppercase
 * SHA-512 of our notification password, the sender's account and bank code,
 * the virtual account number and the amount with two decimals.
 */
export const isValidNotificationHash = (notification: PaymentNotification): boolean => {
  const password = config.payment.ninePsb.notificationPassword;
  const account = notification.customer?.account;
  const amount = Number(notification.order?.amount);

  if (!password || !notification.hash || !account || !Number.isFinite(amount)) {
    return false;
  }

  const expected = sha512Upper(
    password,
    account.senderaccountnumber ?? '',
    account.senderbankcode ?? '',
    account.number ?? '',
    formatAmount(amount)
  );
  const received = Buffer.from(notification.hash.toUpperCase());
  const wanted = Buffer.from(expected);

  return received.length === wanted.length && crypto.timingSafeEqual(received, wanted);
};

// ==========================================
// Banks
// ==========================================

/** Every bank 9PSB can send to, with the codes its transfer service accepts */
export const listBanks = () => request<BankListResponse>('transfer', '/transfer/getbanks', {});

/**
 * Look up the name on an account. `bankCode` is the BankCode from listBanks.
 * Code 07 means the account doesn't exist, 16 that the bank code is unknown.
 */
export const accountEnquiry = (accountNumber: string, bankCode: string) =>
  request<AccountEnquiryResponse>('transfer', '/account/enquiry', {
    customer: { account: { number: accountNumber, bank: bankCode } },
  });

export const ninePsb = {
  createDynamicAccount,
  confirmPayment,
  listBanks,
  accountEnquiry,
};

export default ninePsb;
