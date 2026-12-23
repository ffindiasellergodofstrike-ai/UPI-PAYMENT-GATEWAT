# UPI Payment Gateway

A hosted INR checkout for one merchant. The storefront server creates the order through a Vercel Function. The function reserves a unique payable amount in Firebase Realtime Database and returns an amount-bearing UPI QR and hosted checkout link. A trusted Android phone can report incoming Paytm for Business notifications. Gmail alerts are optional. The storefront can poll or subscribe to signed webhooks.

## Deploy

Use Node.js 24. The checked-in Vercel cron runs once a day at 21:17 UTC (02:47 IST), so a Hobby project can deploy the test checkout. Use a plan that supports commercial use for live sales. On a plan that supports minute-level cron, set the schedule to `* * * * *` for more frequent Gmail scans and webhook retries. You can also invoke `GET /api/maintenance` with `Authorization: Bearer <CRON_SECRET>` from a trusted scheduler. Android alerts and first webhook attempts are handled immediately in the request path. Link this repository, configure the values in `.env.example`, and deploy. Firebase service-account credentials live only in the server environment. The gateway uses the `upigateway/checkoutV2` subtree. Restrict direct client access with Firebase rules. If the database serves other applications, merge the gateway access restrictions into existing rules before deploying them.

Set `PAYTM_UPI_ID` to the verified receiving VPA for your Paytm for Business account and `PAYTM_PAYEE_NAME` to the displayed merchant name. Check that the generated UPI QR resolves to the expected recipient and that an actual test payment to it appears in the Paytm for Business app. Generate separate random secrets, at least 32 characters, for the API, admin, checkout signing, Android, webhook and cron keys. Set `GATEWAY_V2_ENABLED=true` when configuration is ready. The previous API contract is replaced.

## Merchant dashboard

Open the gateway URL and sign in with `GATEWAY_ADMIN_KEY` from your Vercel Production environment. Create a payment link and share its checkout URL or QR from the Payments tab. Both dashboard and API orders appear here. Use **Verify** after finding the transaction in Paytm for Business or the bank record. Enter the exact amount and UTR. The dashboard never exposes the API or Android secrets. The **Developers** tab shows how to integrate order creation, status polling and webhooks.

Use **Payments → Export data** to download an Excel workbook or UTF-8 CSV. Choose **Orders** for one row per order, including any customer details, or **Customers** for the latest matching name and email per mobile number, order count and last order time. The customer report skips orders without a mobile number. Excel keeps phone numbers and UTRs as text.

Choose the last 7 days, 10 days, 1 month, 3 months, custom dates or all available dates. The dates include both endpoints and use order creation time in IST. Exports cover every matching page and start with the current search and status filters. Only retained records are available. Keep these files private as they may contain personal data.

New QR codes, UPI buttons and their amount reservations expire five minutes after order creation. The amount can be issued again immediately. A queued Android alert can still match the original reservation using its payment timestamp or notification post time. Previously issued orders keep the timestamps saved when they were created. The maintenance job deletes unpaid expired and manually failed orders after seven days. Successful orders and records awaiting payment verification remain in Firebase. Paid records written by earlier versions under other database paths are unaffected. The live dashboard shows orders from this gateway's `checkoutV2` subtree.

## Storefront integration

See the [complete API reference](docs/API.md) for create and status payloads, customer data, Firebase state, webhooks and authenticated dashboard routes.

Keep API credentials on website A's server. Set `MERCHANT_WEBHOOK_URL` to A's HTTPS webhook endpoint. The endpoint is fixed in configuration.

| Method and path | Credentials and input |
| --- | --- |
| `POST /api/gateway?action=create` | `Authorization: Bearer <GATEWAY_API_KEY>` and a stable `Idempotency-Key` for the checkout attempt. JSON `{"reference":"A-1234","amount":"550.00","currency":"INR","customer":{"name":"Test Customer","mobile":"+919876543210","email":"customer@example.com"}}`. |
| `GET /api/gateway?action=status&id=<id>` | Same API bearer. A may poll every 5–10 seconds while the checkout is open. |
| `POST /api/gateway?action=confirm` | `Authorization: Bearer <GATEWAY_ADMIN_KEY>`. JSON `{"id":"<id>","reference":"<12-digit UTR>"}`. Use after comparing the transfer against the Paytm Dashboard or bank records. |
| `GET /api/gateway?action=health` | Reports the gateway enable flag. |

Create returns `id`, your `reference`, `requestedAmount`, `payableAmount`, `checkoutUrl`, `expiresAt` and `matchUntil` (both five minutes after a new order is created) as Unix milliseconds, and for a payable order `upiUri` and `qr` (a PNG data URL). Redirect to the checkout link or display the returned QR on A. Render the **exact payable amount** to the customer. Amounts are strings in INR and the gateway computes in integer paise. An order for `550.00` can receive `550.30`. The gateway reserves each exact amount for one order and releases it as soon as payment succeeds or the five-minute window ends. Released amounts are available for new orders. At a whole-rupee price, the payable amount is at most ₹0.99 above the requested amount. A rupee band has at most 99 available offsets. This is a low-volume checkout. For higher volume, use provider-issued per-order identifiers.

Order status is `pending`, `expired`, `detected`, `succeeded` or `failed`. Signed Paytm Business alerts are matched by receiving account, exact amount, and time window. Set `ANDROID_AUTO_CONFIRM=true` to finalize a signed Android alert whose amount and payment time or notification post time match a single reservation. A UTR or checkout reference is optional for both first-use and reused amounts. The gateway deduplicates Android notification IDs and checks any UTR supplied by the alert. Gmail matches produce `detected` rather than `succeeded`. An earlier Android-detected payment can be rechecked in the dashboard when its original match is still available. Dashboard verification produces `verification: "dashboard_verified"`. A merchant can use these verification values to decide when to fulfil.

### Webhook

The gateway saves the webhook in Firebase in the same transaction as the status change. It attempts immediate delivery for Android and merchant confirmation. The maintenance job processes Gmail and retries failed deliveries. The body contains `id`, `type` (`payment.detected` or `payment.succeeded`), `createdAt`, and `payment`. Signatures are `sha256=<hex HMAC-SHA256>` over `<x-gateway-timestamp>.<raw request body>` using `MERCHANT_WEBHOOK_SECRET`.

On A, verify the signature against the **raw** body in constant time, reject timestamps outside a short window such as five minutes, and deduplicate by the signed body’s event ID. The same event ID is reused on retry. Acknowledge with a 2xx after accepting it durably. Events can arrive out of order after retries. Never downgrade a succeeded order when a detected event arrives later. After 12 failed attempts the delivery stays in Firebase as failed for review.

## Android observer

Download the [Observer 1.1 APK](android/download/upi-gateway-observer-debug.apk), or build the `android/` project using Android Studio with JDK 17+ and Android SDK 35 or Gradle 8.11.1 with `gradle :app:assembleDebug` from `android/`. Install it on the same Android phone that receives Paytm for Business notifications. Enter the gateway HTTPS origin, `ANDROID_DEVICE_ID`, and `ANDROID_OBSERVER_SECRET` in the app's setup screen after installing it. For example, `paytm-phone-1` is a merchant-chosen label, and the signing secret authenticates the phone's messages. The production gateway and the phone must have the same values. Grant notification access. Use an automatic date and time setting. Android may defer background jobs and notifications while the phone is offline or battery-restricted. The observer retries queued deliveries and keeps its signing key in Android Keystore. The receiver only accepts Paytm for Business alerts, and raw notification text is not retained in Firebase. The observer supports one configured device.

### Locked phone setup and verification

The bundled 1.1 APK uses a new signing certificate. Before replacing 1.0, allow pending alerts to finish and ensure you have your gateway URL, device ID and signing secret available privately. Uninstall the old UPI Gateway Observer, install 1.1, save the same settings and enable notification access. Uninstalling clears local data. Keep the signing key for future updates outside source control.

Allow Paytm for Business to post notifications. Allow background data, unrestricted battery use and auto-start where available for both apps. Unlock once after a reboot. The observer listens while the screen is locked, briefly holds a partial wake lock to attempt HTTPS delivery and queues retries through Android JobScheduler. It cannot receive notifications that Android suppresses, and offline or battery-restricted devices can still be delayed. Its status shows the permission, queued count and last server result.

Use an order's exact QR amount including paise. Check **Android observer → Notification logs** for payment time, notification post time and server arrival time in IST. A signed Paytm receipt with a valid payment time can match its original five-minute reservation even if the notification was posted after expiry, within the existing 24-hour limit. The gateway recognizes Hindi and English Paytm timestamps with optional comma and seconds. Whole-rupee transfers do not match QR reservations. Check ambiguous results against merchant records before using Verify. A successful HTTP response alone does not mean an order was paid.

## Gmail observer

Enable Gmail API for your Google Cloud OAuth project. Obtain a refresh token with `https://www.googleapis.com/auth/gmail.readonly` for the merchant mailbox and configure `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN`. For a web OAuth client, register the redirect URI used by your consent flow. A Google OAuth consent screen in Testing can issue refresh tokens that expire after seven days. Use an appropriate durable consent configuration for continuous operation.

Set `GMAIL_ALERT_SENDERS` to the exact sending addresses seen on genuine Paytm or bank credit alerts, separated by commas. Optionally filter by a Gmail label ID. The gateway searches recent mail via Gmail API without modifying the inbox. It checks the allowlist and Gmail DMARC before reading credit evidence. Generic credit alerts need a 12-digit UTR/RRN. If Android and Gmail carry the same UTR, it can only attach to one order.

For automatic confirmation, set `GMAIL_AUTO_CONFIRM=true` after validating a genuine credit template. New links display an ID like `GWP00000000000101`. The UPI QR and intent send it as the `tr` transaction reference and in the payment note. When Paytm for Business returns that ID in the email's **Order ID** field, the gateway looks up the order directly and checks its receiving account, exact amount from both subject and body, and IST payment window. A ₹1.00 credit cannot verify a ₹1.07 checkout. Set `GMAIL_PAYTM_MERCHANT_NAME` to the exact **In Account of** value if it differs from `PAYTM_PAYEE_NAME`. The sender must be allowlisted and pass Gmail DMARC.

Older links issued without a gateway reference can still match a Paytm `MOB…` receipt when exactly one historical reservation matches the amount and time. New links require their own echoed ID for this receipt format. Other credit templates need a matching `Order <gateway ID or UUID>` note and a UTR/RRN to auto-confirm. Duplicate receipt IDs cannot confirm a second payment. The **Email verification** page shows recent results without exposing the email contents.

For prompt processing on receipt, enable authenticated Google Pub/Sub push:

1. In the Google Cloud project used for Gmail API, create a topic and give `gmail-api-push@system.gserviceaccount.com` its Pub/Sub Publisher role. Set `GMAIL_PUBSUB_TOPIC` to `projects/<project>/topics/<topic>`.
2. Create a wrapped push subscription to `https://<gateway-origin>/api/gateway?action=gmail-push`. Enable push authentication and select a dedicated service account. Set `GMAIL_PUBSUB_SERVICE_ACCOUNT` to its email, `GMAIL_PUBSUB_SUBSCRIPTION` to `projects/<project>/subscriptions/<subscription>` and `GMAIL_PUBSUB_AUDIENCE` to the exact audience configured on the subscription. Grant the Pub/Sub service agent the permissions required to mint push tokens for that account.
3. Set `GMAIL_MAILBOX` to the primary Gmail address associated with the refresh token. Keep the optional `GMAIL_ALERT_LABEL_ID` restricted to incoming payment alerts to reduce unrelated notifications.
4. Run `/api/maintenance` once with the existing `CRON_SECRET` bearer to start the Gmail watch. The existing daily cron renews the watch and scans for missed notifications. Use an isolated mailbox, Vercel environment and Firebase database when testing.

Storefronts can confirm orders using the [merchant verification API](docs/API.md#verify-a-payment-before-fulfilment), or receive signed `payment.succeeded` webhooks if a merchant endpoint is configured. The push path attempts delivery after processing the alert. Confirmation timing depends on when the sender delivers the email and when Google delivers the push.

## Verification

Run `npm ci && npm test`. The tests simulate the Android and Gmail alerts, atomic order matching, browser checkout and signed webhook deliveries. Live verification requires merchant Android, Gmail and Firebase configuration.

The Android notification format and exact-amount matching follow [PayGate](https://github.com/Phloraxx/payment-api). The Gmail design uses the read-only API and amount/UTR extraction approach documented by [YouPI-PG](https://github.com/youpi-pg/YouPI-PG/blob/main/docs/OBSERVERS_SETUP.md).
