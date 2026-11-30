/**
 * Fill in 9PSB bank codes for saved provider bank accounts
 *
 * Accounts saved before 9PSB only carry Paystack's bank code, which differs
 * from 9PSB's for many banks. This matches each account's bank against 9PSB's
 * bank list (src/lib/nip-banks.ts) and saves the code on accounts that don't
 * have one yet. Banks that can't be matched with confidence are listed, so
 * those providers can be asked to add their account again.
 *
 * Needs NINEPSB_PUBLIC_KEY / NINEPSB_PRIVATE_KEY. Reports only, unless run
 * with --apply:
 *
 *   TS_NODE_PROJECT=tsconfig.server.json npx ts-node --transpile-only \
 *     -r tsconfig-paths/register scripts/map-nip-bank-codes.ts [--apply]
 */

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ninePsb, NINEPSB_SUCCESS } from '@/lib/ninepsb';
import { findNipBankCode } from '@/lib/nip-banks';

const apply = process.argv.includes('--apply');

const main = async () => {
  const banks = await ninePsb.listBanks();
  if (banks.code !== NINEPSB_SUCCESS || !banks.BankList?.length) {
    throw new Error(`Could not fetch 9PSB's bank list: ${banks.code} ${banks.message}`);
  }
  const nipBanks = banks.BankList;
  const nipNames = new Map(nipBanks.map((bank) => [bank.BankCode, bank.BankName]));

  const prisma = new PrismaClient();
  try {
    const accounts = await prisma.providerBankAccount.findMany({
      where: { OR: [{ nipBankCode: null }, { nipBankCode: { isSet: false } }] },
      select: { id: true, providerId: true, bankCode: true, bankName: true, accountNumber: true },
    });

    const matched: { id: string; nipBankCode: string }[] = [];
    const unmatched: typeof accounts = [];

    for (const account of accounts) {
      const nipBankCode = findNipBankCode({ code: account.bankCode, name: account.bankName }, nipBanks);
      if (nipBankCode) {
        matched.push({ id: account.id, nipBankCode });
        console.log(`  ${account.bankName} (${account.bankCode}) -> ${nipNames.get(nipBankCode)} (${nipBankCode})`);
      } else {
        unmatched.push(account);
      }
    }

    console.log(`\n${accounts.length} accounts without a 9PSB code: ${matched.length} matched, ${unmatched.length} not`);
    for (const account of unmatched) {
      console.log(
        `  NOT MATCHED: ${account.bankName} (${account.bankCode}), account ending ${account.accountNumber.slice(-4)}, provider ${account.providerId}`
      );
    }

    if (!apply) {
      console.log('\nNothing changed. Run again with --apply to save the matched codes.');
      return;
    }

    for (const { id, nipBankCode } of matched) {
      await prisma.providerBankAccount.update({ where: { id }, data: { nipBankCode } });
    }
    console.log(`\nSaved 9PSB codes on ${matched.length} accounts.`);
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
