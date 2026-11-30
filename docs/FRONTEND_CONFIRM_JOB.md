# Getting customers to confirm a finished job

Implementation note for the mobile app. Full reference:
[`completeService`](FRONTEND_API_GUIDE.md#completeservice),
[`confirmServiceDelivery`](FRONTEND_API_GUIDE.md#confirmservicedelivery) and
[`remindCustomerToConfirm`](FRONTEND_API_GUIDE.md#remindcustomertoconfirm).

## Why it matters

The customer pays before the job, and Easykonnet holds the money until the job
is finished:

- **The customer confirms:** the provider is paid **24 hours later**. Those 24
  hours are the window for a dispute.
- **The customer never confirms:** the provider waits **7 days** after marking
  the job done.

So the app should always push the customer to confirm, and the provider needs a
way to remind them.

## Customer app: always prompt to confirm

When a booking has `status: "COMPLETED"`, `customerConfirmedAt: null` and
`paymentReleasedAt: null`:

- Show a **prominent prompt** on the booking and in the bookings list, for
  example "Your provider says the job is done", with two buttons:
  - **Confirm job done**: call `confirmServiceDelivery(bookingId)`.
  - **Report a problem**: start a dispute with `createDispute`.
- Keep showing it until the customer confirms, a dispute is opened, or the
  payment is released.
- After confirming, show "{provider} will be paid on {paymentReleaseAt}.
  Report a problem before then."

When the provider marks the job done, the customer now gets a push and an
in-app notification asking them to confirm. Previously it asked for a review.

- **Push:** action `completed`, message "Your provider marked {service} as
  done. Please confirm the job in the app."

Open the booking with the confirm prompt when it is tapped.

## Provider app: "Remind customer" button

On a provider's booking, show **Remind customer to confirm** when all of these
are true:

- `status` is `COMPLETED`
- `customerConfirmedAt` is null
- `paymentReleasedAt` is null
- `payment.status` is `COMPLETED`

Call:

```graphql
mutation RemindCustomerToConfirm($bookingId: ID!) {
  remindCustomerToConfirm(bookingId: $bookingId) {
    bookingId
    sentAt
    nextReminderAt
    autoReleaseAt
  }
}
```

- **Limit:** one reminder per booking every **12 hours**. Disable the button
  until `nextReminderAt`, for example "You can remind again at 9:00 PM". The
  booking also has `confirmationReminderSentAt`, so after a reload you can
  work it out as that time plus 12 hours.
- **Payment date:** `autoReleaseAt` is when the provider gets paid even if the
  customer never responds. It's useful to show: "You'll be paid by
  {autoReleaseAt} at the latest."
- **Showing errors:** show the `message` from any error. The ones to expect:
  - `REMINDER_TOO_SOON`: `extensions.nextReminderAt` says when the next
    reminder is allowed.
  - `ALREADY_CONFIRMED`: refetch the booking. The customer has confirmed.
  - `INVALID_BOOKING_STATUS`: refetch the booking. It may now be disputed.

## What the customer receives from a reminder

- **In-app notification:** type `BOOKING_COMPLETED`, titled "Please confirm
  your job". It also arrives as the socket event `notification:new`.
- **Push:** the same title, with data
  `{ "type": "BOOKING", "bookingId": "…", "action": "confirm_reminder" }`.
  Open the booking with the confirm prompt when it is tapped.
- **The message:** "{Business name} has asked you to confirm that {service} is
  done. If everything is fine, confirm the job in the app. If something is
  wrong, raise a dispute before {date} (Lagos time), when the payment is
  released to the provider automatically."
