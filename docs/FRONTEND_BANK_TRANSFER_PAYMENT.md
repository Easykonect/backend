# Paying for a booking by bank transfer (9PSB)

Implementation note for the mobile app. The full reference for both operations
is in [FRONTEND_API_GUIDE.md](FRONTEND_API_GUIDE.md#starttransferpayment).

## What is changing

We are moving customer payments from Paystack to 9PSB. With 9PSB the customer
pays by an ordinary bank transfer from their own banking app:

1. The app asks the backend for a one-time account number for the booking.
2. The customer transfers the exact amount to that account.
3. The backend sees the money arrive and marks the booking as paid. This is
   the same as a successful Paystack payment today, with the same
   notifications.

There is no checkout web page, no card entry and no redirect.

## Status: we're switching from Paystack soon

- The backend is ready. Bank transfer payment is **switched off on the
  server** until the switch. Until then, `startTransferPayment` returns the
  error `TRANSFER_PAYMENT_DISABLED`.
- **This screen has to be in a store release before the switch.** Once the
  server switches to 9PSB, bank transfer is how customers pay:
  - `startTransferPayment` works.
  - `initializePayment` (Paystack checkout) answers `PAYSTACK_DISABLED`.
- **The app shouldn't depend on which provider is in use.** Show "Pay by bank
  transfer" whenever `startTransferPayment` doesn't answer
  `TRANSFER_PAYMENT_DISABLED`. Show card/USSD whenever `initializePayment`
  doesn't answer `PAYSTACK_DISABLED`. Then the same release works before and
  after the switch.
- **`payWithWallet` is unchanged.**
- **We're keeping escrow, so the wallet, withdrawal and payout screens stay
  as they are.** Two things change underneath:
  - **The bank picker (`banks`) switches to 9PSB's list.** Some bank codes
    differ from Paystack's, for example OPay `999992` becomes `100004`.
    Always use `code` from `banks` and never hard-code bank codes.
  - **Withdrawals usually show `COMPLETED` straight after an admin processes
    them.** With Paystack they waited for a webhook.

## The screen flow

### 1. Customer taps "Pay by bank transfer" on an accepted booking

Call `startTransferPayment(bookingId)`:

```graphql
mutation StartTransferPayment($bookingId: ID!) {
  startTransferPayment(bookingId: $bookingId) {
    reference
    accountNumber
    accountName
    bankName
    amount
    expiresAt
    status
    payment { id status }
  }
}
```

**Save `reference`.** You need it for the "I've paid" button.

### 2. Show the payment details

Show these on one screen:

| Show | From | Notes |
|---|---|---|
| Amount | `amount` | Naira, e.g. ₦15,000.00. Say clearly that it must be **exactly** this amount. 9PSB rejects any other amount. |
| Bank | `bankName` | `9PSB (9 Payment Service Bank)` |
| Account number | `accountNumber` | Give it a copy button. This matters most, since customers paste it into their bank app. |
| Account name | `accountName` | e.g. `Easykonnet Booking 1A2B3C4D` |
| Time left | `expiresAt` | Count down from `expiresAt` (ISO time, about 2 hours ahead). |

Some points for the copy and layout:

- **Unexpected account name.** When the customer types the account number,
  their bank may show `EASYKONNECT/Easykonnet Booking …`. That prefix is
  added by 9PSB; we have asked them to correct the spelling. Tell customers
  it's expected so they don't think it's a scam.
- **One account per booking.** Each booking gets its own account number.
  Customers shouldn't save it as a beneficiary for later.
- **Countdown.** Use `expiresAt` for the countdown, not `status`. `status`
  stays `OPEN` for a while after expiry. When the timer reaches zero, show
  "This account has expired" and offer a button that calls
  `startTransferPayment` again for a new account.

### 3. Know when the money arrives

Most transfers arrive within a minute or two. When they do:

- the booking's `payment.status` becomes `COMPLETED` and `paymentMethod` is
  `bank_transfer`;
- the customer gets the usual "Payment Successful" notification (type
  `PAYMENT_RECEIVED`, with `metadata.bookingId` and `metadata.paymentId`),
  as a push and as the socket event `notification:new`.

While the payment screen is open:

- **Listen for `notification:new`.** When one arrives with type
  `PAYMENT_RECEIVED` for this booking, refetch the booking or payment and
  move to the success screen.
- **Poll as a backup.** Refetch `paymentByBooking` about every 15 seconds
  while the screen is visible, and stop when the screen closes. Polling is
  cheap; it only reads our database.
- **Treat the socket as a hint.** Always confirm `payment.status ===
  "COMPLETED"` from the API before showing success.

### 4. "I've paid" button

Call `checkTransferPayment(reference)`. It asks 9PSB right away and applies
the payment if it has arrived:

```graphql
mutation CheckTransferPayment($reference: String!) {
  checkTransferPayment(reference: $reference) {
    paid
    message
    status
    payment { id status }
  }
}
```

- **`paid: true`:** go to the success screen.
- **`paid: false`:** show `message` ("We haven't received this transfer yet…")
  and keep the screen open.
- **Rate limit:** 10 calls per 10 minutes per user. Disable the button for
  about 30 seconds after each tap. Never call it on a timer; use
  `paymentByBooking` for polling.

### 5. Customer leaves and comes back

Calling `startTransferPayment` again for the same booking:

- **15 minutes or more left on the account:** returns the **same** account
  and reference. It's safe to call each time the screen opens; you don't have
  to store the account yourself.
- **Less than 15 minutes left:** issues a new account. Show the new details.
  Any money sent to the old account is still picked up and applied.

## Errors to handle

| Code | When | What the app should do |
|---|---|---|
| `TRANSFER_PAYMENT_DISABLED` | Switched off on the server | Hide the bank transfer option and use the Paystack flow |
| `TRANSFER_PAYMENT_UNAVAILABLE` | 9PSB couldn't be reached | "Please try again shortly" with a retry button |
| `PAYMENT_ALREADY_COMPLETED` | The booking is already paid | Refetch and show the paid booking |
| `INVALID_BOOKING_STATUS`, `BOOKING_NOT_FOUND`, `UNAUTHORIZED`, `ACCOUNT_RESTRICTED` | Same as `initializePayment` | Same handling as today |
| `PAYMENT_NOT_FOUND` (check only) | The reference isn't this user's | Go back to the booking |
| `RATE_LIMIT_EXCEEDED` (check only) | Too many "I've paid" taps | Show the message; `extensions.resetIn` is seconds to wait |

## Edge cases the backend already handles

You don't need to build anything for these, but support staff should know
about them:

- **The customer pays twice.** The booking is paid once and the second
  transfer goes to the customer's Easykonnet wallet, the same as with
  Paystack today.
- **The booking can no longer be paid.** For example it was cancelled after
  the account was issued. The money goes to the customer's wallet.
- **A notification from 9PSB is lost.** A background job checks open accounts
  every 10 minutes, so the payment is still applied.
- **A wrong amount gets through.** The admins are alerted to handle it by
  hand.

## Testing

- In the test environment you can issue accounts as soon as the switch is on
  there. Ask me to turn it on.
- 9PSB's sandbox has no way yet to fake an incoming transfer; we have asked
  them for one. Until then, test the display, countdown, expiry, retry and
  error states. The success screen can be tested by paying a test booking
  with `payWithWallet` or a Paystack test card, since a paid booking looks
  the same whichever way it was paid.
