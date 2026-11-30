/**
 * Matching banks from Paystack's list to 9PSB's
 *
 * Saved bank accounts carry Paystack's bank code. 9PSB uses the same code for
 * the big commercial banks and for banks with a 6-digit NIP code, but a
 * different one for many others (OPay is 999992 at Paystack and 100004 at
 * 9PSB). Those are matched by name, and a bank that can't be matched with
 * confidence is left unmatched for the provider to choose again.
 *
 * No runtime imports, so scripts can use it too.
 */

import type { NinePsbBank } from './ninepsb';

/**
 * 3-digit codes that mean the same commercial bank in both lists. Other short
 * codes are never trusted: 561 is NOVA Bank in Paystack's list and New
 * Prudential Bank in 9PSB's.
 */
const SHARED_SHORT_CODES = new Set([
  '011', '023', '030', '032', '033', '035', '044', '050', '057', '058',
  '063', '068', '070', '076', '082', '100', '101', '102', '105', '106',
  '107', '214', '215', '221', '232', '301', '302', '303',
]);

/**
 * Paystack codes whose 9PSB entry can't be found from the name in Paystack's
 * list, mapped to the name 9PSB uses
 */
const NAME_ALIASES: Record<string, string> = {
  '50211': 'KUDA',
  '50515': 'MONIEPOINT',
  '999992': 'OPAY',
  '999991': 'PALMPAY',
  '00103': 'GLOBUS',
  '526': 'PARALLEX',
  '035A': 'WEMA',
};

// Words bank names carry in one list and not the other
const NAME_NOISE = new Set([
  'PLC', 'LIMITED', 'LTD', 'NIGERIA', 'NIG', 'NIGERIAN', 'OF', 'THE', 'BANK',
  'COMPANY', 'DIGITAL', 'SERVICES', 'SERVICE', 'MFB', 'MICROFINANCE',
]);

/** A bank's name without punctuation and the words the two lists disagree on */
export const bankNameCore = (name: string): string =>
  name
    .toUpperCase()
    .replace(/&/g, ' AND ')
    .replace(/\(.*?\)/g, ' ')
    .replace(/MICRO\s*-?\s*FINANCE/g, ' MFB ')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !NAME_NOISE.has(word))
    .join(' ');

/**
 * 9PSB's code for a bank from Paystack's list, or null when it can't be told
 * with confidence
 */
export const findNipBankCode = (
  bank: { code: string; name: string },
  nipBanks: NinePsbBank[]
): string | null => {
  const codes = new Set(nipBanks.map((nip) => nip.BankCode));

  if (SHARED_SHORT_CODES.has(bank.code) && codes.has(bank.code)) {
    return bank.code;
  }

  if (/^\d{6}$/.test(bank.code) && codes.has(bank.code)) {
    return bank.code;
  }

  const alias = NAME_ALIASES[bank.code];
  const wanted = alias ?? bankNameCore(bank.name);
  const sameName = nipBanks.filter((nip) => bankNameCore(nip.BankName) === wanted);
  if (sameName.length === 1) {
    return sameName[0].BankCode;
  }

  if (alias) {
    const startsWith = nipBanks.filter((nip) => bankNameCore(nip.BankName).split(' ')[0] === alias);
    if (startsWith.length === 1) {
      return startsWith[0].BankCode;
    }
  }

  return null;
};
