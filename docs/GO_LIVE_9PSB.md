# Switching payments from Paystack to 9PSB

Runbook for the backend engineer doing the switch on the production server.
It holds no keys or passwords: those go in `~/shared/.env` on the server
only, set with `set-env NAME`.

## What the switch changes

One setting, `PAYMENT_PROVIDER=9psb`, moves everything at once:

| Part | Before (paystack) | After (9psb) |
|---|---|---|
| Customer payment | `initializePayment` (Paystack checkout) | `startTransferPayment` (one-time 9PSB account). `initializePayment` answers `PAYSTACK_DISABLED`. |
| Bank list (`banks`) | Paystack's list and codes | 9PSB's list and codes |
| Account name check | Paystack | 9PSB account enquiry |
| Provider withdrawals | Paystack transfer, webhook | Transfer from Easykonnet's 9PSB account; unclear answers settled by the status check every 10 minutes |

Escrow, the wallet, disputes, release timing, commission and the ₦50
withdrawal fee don't change.

It's a one-way switch. Bank accounts added after it carry 9PSB's bank codes,
which Paystack doesn't use for every bank.

## What we need before starting

From 9PSB:

1. **Live keys and the live base URL.** These go in `NINEPSB_PUBLIC_KEY`,
   `NINEPSB_PRIVATE_KEY` and `NINEPSB_BASE_URL`.
2. **Easykonnet's 9PSB account number.** Withdrawals are sent from this
   account, and it goes in `NINEPSB_SETTLEMENT_ACCOUNT_NUMBER`. Confirm with
   9PSB that customer payments settle into this same account, and that it's
   set up for transfers.
3. **Our server IP whitelisted**, if 9PSB requires it: `187.7.25.171`.
4. **Our notification URL registered**:
   `https://api.easykonnet.com/api/webhooks/9psb`, with the username and
   password from `NINEPSB_NOTIFICATION_USERNAME` and
   `NINEPSB_NOTIFICATION_PASSWORD`. Send these to 9PSB privately.

From the team:

5. **The app.** A release with the bank transfer payment screen
   (`docs/FRONTEND_BANK_TRANSFER_PAYMENT.md`) is live in the stores.
   Without it, customers can't pay after the switch.

## Steps

1. **Deploy the latest `main`** as usual: pull, `npx prisma generate`, build,
   then `pm2 restart easykonnet-api`.
2. **Clear the test money.** Every wallet balance so far came from Paystack
   test payments.
   - Run `scripts/clear-test-money.ts` without `--apply` and read the report.
   - Run it again with `--apply`.
   - Do this **before** step 3. The script refuses to run once
     `PAYMENT_PROVIDER=9psb` is set.
3. **Set the 9PSB values** with `set-env`:
   - `NINEPSB_BASE_URL`, `NINEPSB_PUBLIC_KEY`, `NINEPSB_PRIVATE_KEY`
   - `NINEPSB_SETTLEMENT_ACCOUNT_NUMBER`, `NINEPSB_SETTLEMENT_ACCOUNT_NAME`
     (default "Easykonnet")
   - `NINEPSB_NOTIFICATION_USERNAME`, `NINEPSB_NOTIFICATION_PASSWORD`
   - `PAYMENT_PROVIDER=9psb`
4. **Restart with the new settings:** `pm2 restart easykonnet-api --update-env`.
5. **Fill in 9PSB bank codes for saved bank accounts:**
   - Run `scripts/map-nip-bank-codes.ts` and read the report.
   - Run it again with `--apply`.
   - Ask the providers it lists as unmatched to add their bank account again.
6. **Smoke test with real money.** Keep the amounts small.
   1. Book a cheap test service and pay with `startTransferPayment` from a
      real bank app.
   2. Check the payment becomes `COMPLETED` within a minute. If it only
      completes after about 10 minutes, the notification isn't reaching us:
      check the URL and login with 9PSB.
   3. Request and process a small withdrawal to a real account. Check it
      becomes `COMPLETED` and the money arrives.
7. **Watch for a day.** Check the `9PSB` lines in the PM2 logs and Sentry,
   and the admin notifications about unmatched payments or unclear
   withdrawals.

## Going back

1. **Set `PAYMENT_PROVIDER=paystack`** and restart with `--update-env`.
   Paystack checkout and payouts return.
2. **Check bank accounts added during the 9PSB period.** They carry 9PSB's
   codes, so check them before paying them through Paystack.
3. **Finish open 9PSB withdrawals.** Withdrawals already sent through 9PSB
   are still settled with 9PSB's status check, as long as the 9PSB keys stay
   set.
