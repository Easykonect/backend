/**
 * Which payment provider is in use (PAYMENT_PROVIDER): Paystack, or 9PSB
 * after the switch. See config.payment.provider.
 */

import { config } from '@/config';

export type PaymentProvider = 'paystack' | '9psb';

export const paymentProvider = (): PaymentProvider => config.payment.provider;

export const usesNinePsb = (): boolean => paymentProvider() === '9psb';
