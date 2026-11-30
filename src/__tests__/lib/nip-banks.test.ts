/**
 * Matching Paystack's bank codes to 9PSB's, with entries copied from both
 * live lists (November 2026)
 */

import { bankNameCore, findNipBankCode } from '@/lib/nip-banks';

const nipBanks = [
  { BankCode: '044', BankName: 'Access Bank', BankLongCode: '000014' },
  { BankCode: '058', BankName: 'GTBank Plc', BankLongCode: '000013' },
  { BankCode: '035', BankName: 'Wema/ALAT', BankLongCode: '000017' },
  { BankCode: '561', BankName: 'New Prudential Bank', BankLongCode: '090108' },
  { BankCode: '100004', BankName: 'Opay Digital Services', BankLongCode: '100004' },
  { BankCode: '100033', BankName: 'Palmpay', BankLongCode: '100033' },
  { BankCode: '090497', BankName: 'PALMCOAST MFB', BankLongCode: '090497' },
  { BankCode: '090267', BankName: 'Kuda Microfinance bank', BankLongCode: '090267' },
  { BankCode: '090405', BankName: 'Moniepoint Microfinance Bank', BankLongCode: '090405' },
  { BankCode: '090416', BankName: 'MONIEKING MFB', BankLongCode: '090416' },
  { BankCode: '000027', BankName: 'GLOBUS Bank', BankLongCode: '000027' },
  { BankCode: '000030', BankName: 'PARALLEX BANK', BankLongCode: '000030' },
  { BankCode: '120001', BankName: '9 PAYMENT SERVICE BANK', BankLongCode: '120001' },
  { BankCode: '090110', BankName: 'VFD Microfinance Bank', BankLongCode: '090110' },
  { BankCode: '090108', BankName: 'New Prudential MFB', BankLongCode: '090108' },
];

describe('findNipBankCode', () => {
  it.each([
    ['044', 'Access Bank', '044'],
    ['058', 'Guaranty Trust Bank', '058'],
    ['999992', 'OPay Digital Services Limited (OPay)', '100004'],
    ['999991', 'PalmPay', '100033'],
    ['50211', 'Kuda Bank', '090267'],
    ['50515', 'Moniepoint MFB', '090405'],
    ['00103', 'Globus Bank', '000027'],
    ['526', 'Parallex Bank', '000030'],
    ['035A', 'ALAT by WEMA', '035'],
    ['120001', '9mobile 9Payment Service Bank', '120001'],
    ['566', 'VFD Microfinance Bank', '090110'],
  ])('maps Paystack %s (%s) to 9PSB %s', (code, name, expected) => {
    expect(findNipBankCode({ code, name }, nipBanks)).toBe(expected);
  });

  it('does not trust a short code the two lists use for different banks', () => {
    expect(findNipBankCode({ code: '561', name: 'NOVA BANK' }, nipBanks)).toBeNull();
  });

  it('leaves a bank unmatched when the name fits more than one 9PSB bank', () => {
    expect(findNipBankCode({ code: '51999', name: 'New Prudential' }, nipBanks)).toBeNull();
  });

  it('leaves a bank 9PSB does not list unmatched', () => {
    expect(findNipBankCode({ code: '068', name: 'Standard Chartered Bank' }, nipBanks)).toBeNull();
  });
});

describe('bankNameCore', () => {
  it('drops punctuation and words the lists disagree on', () => {
    expect(bankNameCore('OPay Digital Services Limited (OPay)')).toBe('OPAY');
    expect(bankNameCore('Kuda Microfinance bank')).toBe('KUDA');
    expect(bankNameCore('Petra Micro-Finance Bank Plc')).toBe('PETRA');
  });
});
