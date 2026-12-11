# Email (Gmail SMTP + app password)

Sends email from one Gmail account.

| Path | Purpose |
| --- | --- |
| `src/lib/email/gmail.ts` | SMTP transport and `sendEmail()` |
| `src/lib/email/templates/` | Email templates |
| `src/lib/email/errors.ts` | Error codes and SMTP error mapping |
| `src/services/notification.service.ts` | New-enquiry notifications |
| `src/lib/email/send-handler.ts` | Auth, rate limit and validation for the API |
| `src/validations/email.schema.ts` | Message validation and TypeScript types |
| `src/app/api/email/send/route.ts` | `POST /api/email/send` |
| `tests/email/` | Tests (`npm test`) |

Nodemailer delivers the mail through `smtp.gmail.com` on port 465 (TLS).

## Setup

### 1. Create an app password

1. Turn on **2-Step Verification** for the sending Google account.
2. Open [App passwords](https://myaccount.google.com/apppasswords), create one and copy the 16 characters.

### 2. Environment variables

Set these in `.env.local`, and in the hosting provider's environment for production. Never add a `NEXT_PUBLIC_` prefix and never commit real values.

```env
GMAIL_USER=
GMAIL_APP_PASSWORD=
```

`GMAIL_USER` must be the account that owns the app password. Spaces in the password are ignored.

Restart the server after changing either of them.

## API

`POST /api/email/send`

Requires a signed-in admin session cookie for a `SUPER_ADMIN` or `ADMIN`. `EDITOR` accounts are refused.

| Field | Type | Notes |
| --- | --- | --- |
| `to` | string or string[] | Required. Bare addresses only |
| `cc`, `bcc` | string or string[] | Optional |
| `replyTo` | string | Optional, one address |
| `subject` | string | Required, one line, up to 200 characters |
| `html` | string | Up to 500,000 characters |
| `text` | string | Up to 200,000 characters |

At least one of `html` or `text` is required; send both for the best deliverability. Up to 20 recipients across `to`, `cc` and `bcc`. Unknown fields are rejected, including `from` and `attachments` (attachments are not supported).

Success (`200`):

```json
{ "success": true, "message": "Email sent successfully", "messageId": "<id@gmail.com>" }
```

Failure:

```json
{
  "success": false,
  "message": "Failed to send email: the message is invalid",
  "code": "INVALID_MESSAGE",
  "errors": { "to": ["Enter a valid email address"] }
}
```

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `INVALID_JSON`, `INVALID_MESSAGE` | Bad request, or Gmail refused the message |
| 401 | `UNAUTHORIZED` | No valid session, or the user is inactive |
| 403 | `FORBIDDEN` | Role may not send email |
| 413 | `PAYLOAD_TOO_LARGE` | Body over 2 MB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Not `application/json` |
| 429 | `RATE_LIMITED` | This app's limit or Gmail's quota |
| 502 | `AUTH_FAILED` | Wrong address or app password, or the app password was revoked |
| 502 | `PROVIDER_UNAVAILABLE` | Connection error or timeout. The email may have been sent: check Sent before retrying |
| 503 | `NOT_CONFIGURED` | An environment variable is missing (named in the server log) |
| 500 | `SEND_FAILED` | Unexpected error |

## Testing with Postman

1. Run `npm run dev` and sign in at `http://localhost:3000/admin/login`.
2. In the browser's developer tools, open **Application → Cookies** and copy the value of the `session` cookie.
3. In Postman, create a `POST` request to `http://localhost:3000/api/email/send`.
4. Under **Headers**, add `Cookie: session=<value>`.
5. Under **Body**, choose **raw → JSON**:

```json
{
  "to": "you@example.com",
  "subject": "Welcome to Our Company",
  "html": "<h1>Welcome!</h1><p>Thank you for contacting us.</p>",
  "text": "Welcome! Thank you for contacting us."
}
```

The same with curl:

```bash
curl -i http://localhost:3000/api/email/send \
  -H 'Content-Type: application/json' \
  -H 'Cookie: session=<value>' \
  -d '{"to":"you@example.com","subject":"Test","text":"Hello"}'
```

More cases to try: remove the cookie (401), set `to` to `abc` (400), remove `subject` (400), remove both `html` and `text` (400).

The session cookie grants full admin access for up to 7 days, so don't save it in a shared Postman collection.

## Sending from server code

Call the service directly from server actions and route handlers. Do not call the HTTP API from your own server.

```ts
import { sendEmail } from "@/lib/email/gmail";
import { contactNotificationEmail } from "@/lib/email/templates";

await sendEmail({
  to: "clinic@example.com",
  replyTo: enquiry.email,
  ...contactNotificationEmail(enquiry),
});
```

`sendEmail` validates its input and throws `EmailError` (`code`, `status`). It does **not** check who is calling or apply a rate limit. In any public flow, add both yourself, fix the recipient or tie it to a verified record, and catch the error so a mail failure doesn't lose the user's submission.

| Template | Input |
| --- | --- |
| `welcomeEmail` | `name?` |
| `otpEmail` | `name?`, `code`, `expiresInMinutes` |
| `passwordResetEmail` | `name?`, `resetUrl`, `expiresInMinutes` |
| `orderConfirmationEmail` | `name?`, `orderId`, `items`, `currency?` (INR) |
| `bookingConfirmationEmail` | `preferredDate?` |
| `contactNotificationEmail` | `name`, `email`, `message`, plus optional enquiry fields |
| `customEmail` | `subject`, `html`, `text?` |

Templates escape their inputs, except `customEmail`, which sends your HTML as is. They only render email: reset-token generation, storage and checking are not included.

## Booking forms

The forms on the home, services and Contact pages save the enquiry as soon as they are submitted. Email addresses are not verified. Each IP may submit 5 times every 10 minutes.

## Testing real delivery

```bash
npm run email:test -- you@example.com
```

It reads `.env.local`, sends one message and prints the message ID, or says why it failed.

## Enquiry notifications

Every new enquiry from either form is emailed to `thefysit@gmail.com` plus the addresses saved under **Admin → Email notifications**, with the visitor as Reply-To. If the email fails, the enquiry is still saved and the failure is logged.

The person who booked also gets a short confirmation (at most 3 per address and 100 overall per hour). It repeats nothing they typed except the preferred date.

## Limits and security

- This app allows 20 requests per user per 10 minutes and 200 per hour overall. Calls made directly to `sendEmail` are not counted.
- The limiter is in memory (`src/lib/rate-limit.ts`): it resets on restart and is per instance. Use a shared store such as Redis on serverless or multi-instance hosting.
- Gmail has its own daily sending limits (roughly 500 recipients for a personal account and 2,000 for Workspace; check [Google's current limits](https://support.google.com/a/answer/166852)). Use a dedicated email provider for bulk mail.
- Logs contain the message ID, recipient count and error code only. Don't log caught SMTP errors: they can include email addresses.
- Sends are not retried automatically, to avoid duplicates.

## Deployment

1. Add the two variables to the production environment.
2. Run `npm test` and `npm run build`.
3. The route needs the Node.js runtime (the default), not Edge, and outbound access to `smtp.gmail.com` on port 465.
4. Send one test email from the deployed site and confirm it arrives.
5. If the app password leaks, delete it in the Google account and create a new one.

Changing the sending account's Google password revokes its app passwords, so create a new one afterwards.
