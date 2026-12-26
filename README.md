# UPI Payment Gateway

A hosted INR checkout for one merchant. The storefront server creates the order through a Vercel Function. The function assigns a unique GWP reference in Firebase Realtime Database and returns an amount-bearing UPI QR and hosted checkout link. A trusted Android phone can report incoming Paytm for Business notifications. Gmail alerts are optional. The storefront can poll or subscribe to signed webhooks.

## Deploy

Follow the [Vercel and Gmail setup guide](docs/VERCEL.md) to add Gmail to the Android-backed gateway and connect a storefront.

Use Node.js 24. The checked-in Vercel cron runs once a day at 21:17 UTC (02:47 IST), so a Hobby project can deploy the test checkout. Use a plan that supports commercial use for live sales. On a plan that supports minute-level cron, set the schedule to `* * * * *` for more frequent Gmail scans and webhook retries. You can also invoke `GET /api/maintenance` with `Authorization: Bearer <CRON_SECRET>` from a trusted scheduler. Android alerts and first webhook attempts are handled immediately in the request path. Link this repository, configure the values in `.env.example`, and deploy. Firebase service-account credentials live only in the server environment. The gateway uses the `upigateway/checkoutV2` subtree. Restrict direct client access with Firebase rules. If the database serves other applications, merge the gateway access restrictions into existing rules before deploying them.

Set `PAYTM_UPI_ID` to the verified receiving VPA for your Paytm for Business account and `PAYTM_PAYEE_NAME` to the displayed merchant name. Check that the generated UPI QR resolves to the expected recipient and that an actual test payment to it appears in the Paytm for Business app. Generate separate random secrets, at least 32 characters, for the API, admin, checkout signing, Android, webhook and cron keys. Set `GATEWAY_V2_ENABLED=true` when configuration is ready. Use the existing storefront API credentials when updating an installed gateway.

## Merchant dashboard

Open the gateway URL and sign in with `GATEWAY_ADMIN_KEY` from your Vercel Production environment. Create a payment link and share its checkout URL or QR from the Payments tab. Both dashboard and API orders appear here. Use **Verify** after finding the transaction in Paytm for Business or the bank record. Enter the exact amount and UTR. The dashboard never exposes the API or Android secrets. The **Developers** tab shows how to integrate order creation, status polling and webhooks.

Use **Websites** to register each storefront's HTTPS origin and issue it a separate API key. The **Payments** page filters orders by website and shows customer, payment and verification details. A registered website can use the gateway-hosted branded checkout or show the returned UPI QR on its own page. All websites share the configured receiving account. [Integration steps](docs/API.md#storefront-integration)

Open **Websites → Webhook** to copy the payment URL and enable signed deliveries for a registered site. Enter its existing server secret or generate one and save it on the receiver. See [webhook setup](docs/API.md#signed-webhooks).

Use **Payments → Export data** to download Excel, CSV or a plain-text report. Choose **Orders** for payment IDs, amounts, website and verification details or **Customers** for matching contact details, order counts and last order time. The customer report skips orders without a mobile number. Excel keeps phone numbers and UTRs as text.

Choose the last 7 days, 10 days, 1 month, 3 months, custom dates or all available dates. The dates include both endpoints and use order creation time in IST. Exports cover every matching page and start with the current search and status filters. Only retained records are available. Keep these files private as they may contain personal data.

New QR codes and UPI buttons expire five minutes after order creation. A delayed alert can still confirm the original order when its payment time qualifies. Maintenance deletes unpaid expired and manually closed orders after seven days. Successful orders and historical verification evidence are retained.

## Storefront integration

See the [complete API reference](docs/API.md) for create and status payloads, customer data, Firebase state, webhooks and authenticated dashboard routes.

Keep API credentials on website A's server. Set `MERCHANT_WEBHOOK_URL` to A's HTTPS webhook endpoint. The endpoint is fixed in configuration.

| Method and path | Credentials and input |
| --- | --- |
| `POST /api/gateway?action=create` | `Authorization: Bearer <GATEWAY_API_KEY>` and a stable `Idempotency-Key` for the checkout attempt. JSON `{"reference":"A-1234","amount":"550.00","currency":"INR","customer":{"name":"Test Customer","mobile":"+919876543210","email":"customer@example.com"}}`. |
| `GET /api/gateway?action=status&id=<id>` | Same API bearer. A may poll every 5–10 seconds while the checkout is open. |
| `POST /api/gateway?action=confirm` | `Authorization: Bearer <GATEWAY_ADMIN_KEY>`. JSON `{"id":"<id>","reference":"<12-digit UTR>"}`. Use after comparing the transfer against the Paytm Dashboard or bank records. |
| `GET /api/gateway?action=health` | Reports the gateway enable flag. |

Create returns `id`, your `reference`, `requestedAmount`, `payableAmount`, `checkoutUrl`, `expiresAt` and `matchUntil` (both five minutes after a new order is created) as Unix milliseconds, and for a payable order `upiUri` and `qr` (a PNG data URL). Redirect to the checkout link or display the returned QR on A. Render the **exact payable amount** to the customer. Amounts are strings in INR and the gateway computes in integer paise. New orders charge exactly the requested amount. Equal amounts are allowed concurrently. Match payments using the GWP reference, amount and time. Existing orders keep their original payable amounts on idempotent retries.

Order status is `pending`, `expired`, `succeeded` or `failed`. Signed Android alerts can confirm a matching payment with `ANDROID_AUTO_CONFIRM=true`. Authenticated Gmail receipts can independently confirm the same order with `GMAIL_AUTO_CONFIRM=true`. The first valid source confirms the order and queues one success webhook. An alert with insufficient evidence leaves the order unpaid. When an amount previously confirmed by Gmail is reused, a later Android alert needs a payment time or checkout reference to distinguish it from the earlier credit.

### Webhook

The gateway saves the `payment.succeeded` webhook in Firebase in the same transaction as the status change. Android, Gmail and merchant confirmations attempt delivery immediately. On Vercel a failed delivery queues its event ID on `payment-webhook-retries` with exponential backoff. Maintenance recovers missed email pushes and retries retained events. HTML fallback responses do not count as acknowledgements. The body contains `id`, `type`, `createdAt` and `payment`. New registered-store events also include the signed `siteId`. Signatures are `sha256=<hex HMAC-SHA256>` over `<x-gateway-timestamp>.<raw request body>` using `MERCHANT_WEBHOOK_SECRET`.

On A, verify the signature against the raw body in constant time, reject stale timestamps and deduplicate by the signed event ID. The same event ID is reused on retry. Acknowledge with a 2xx after accepting it durably. After 12 failed attempts the delivery stays in Firebase for review.

## Android observer

Download the [Observer 1.1 APK](android/download/upi-gateway-observer-debug.apk), or build the `android/` project using Android Studio with JDK 17+ and Android SDK 35 or Gradle 8.11.1 with `gradle :app:assembleDebug` from `android/`. Install it on the same Android phone that receives Paytm for Business notifications. Enter the gateway HTTPS origin, `ANDROID_DEVICE_ID`, and `ANDROID_OBSERVER_SECRET` in the app's setup screen after installing it. For example, `paytm-phone-1` is a merchant-chosen label, and the signing secret authenticates the phone's messages. The production gateway and the phone must have the same values. Grant notification access. Use an automatic date and time setting. Android may defer background jobs and notifications while the phone is offline or battery-restricted. The observer retries queued deliveries and keeps its signing key in Android Keystore. The receiver only accepts Paytm for Business alerts, and raw notification text is not retained in Firebase. The observer supports one configured device.

### Locked phone setup and verification

The bundled 1.1 APK uses a new signing certificate. Before replacing 1.0, allow pending alerts to finish and ensure you have your gateway URL, device ID and signing secret available privately. Uninstall the old UPI Gateway Observer, install 1.1, save the same settings and enable notification access. Uninstalling clears local data. Keep the signing key for future updates outside source control.

Allow Paytm for Business to post notifications. Allow background data, unrestricted battery use and auto-start where available for both apps. Unlock once after a reboot. The observer listens while the screen is locked, briefly holds a partial wake lock to attempt HTTPS delivery and queues retries through Android JobScheduler. It cannot receive notifications that Android suppresses, and offline or battery-restricted devices can still be delayed. Its status shows the permission, queued count and last server result.

Use an order's exact QR amount including paise. Check **Android observer → Notification logs** for payment time, notification post time and server arrival time in IST. A signed Paytm receipt with a valid payment time can match its original five-minute reservation even if the notification was posted after expiry, within the existing 24-hour limit. The gateway recognizes Hindi and English Paytm timestamps with optional comma and seconds. Whole-rupee payments also require the GWP reference. Check ambiguous results against merchant records before using Verify. A successful HTTP response alone does not mean an order was paid.

## Gmail observer

Enable Gmail API for your Google Cloud OAuth project. Obtain a refresh token with `https://www.googleapis.com/auth/gmail.readonly` for the merchant mailbox and configure `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN`. For a web OAuth client, register the redirect URI used by your consent flow. A Google OAuth consent screen in Testing can issue refresh tokens that expire after seven days. Use an appropriate durable consent configuration for continuous operation.

Set `GMAIL_ALERT_SENDERS` to the exact sending addresses seen on genuine Paytm or bank credit alerts, separated by commas. Optionally filter by a Gmail label ID. The gateway searches recent mail via Gmail API without modifying the inbox. It checks the allowlist and Gmail DMARC before reading credit evidence. Generic credit alerts need a 12-digit UTR/RRN. If Android and Gmail carry the same UTR, it can only attach to one order.

For automatic confirmation, set `GMAIL_AUTO_CONFIRM=true` after validating a genuine credit template. New links display an ID like `GWP00000000000101`. The UPI QR and intent send it as the `tr` transaction reference and in the payment note. When Paytm for Business returns that ID in the email's **Order ID** field, the gateway looks up the order directly and checks its receiving account, exact amount from both subject and body, and IST payment window. A ₹1.00 credit cannot verify a ₹1.07 checkout. Set `GMAIL_PAYTM_MERCHANT_NAME` to the exact **In Account of** value if it differs from `PAYTM_PAYEE_NAME`. The sender must be allowlisted and pass Gmail DMARC.

Automatic confirmation requires the GWP reference. Review unreferenced receipts manually, including older MOB links. Other credit templates also require a UTR/RRN. Duplicate receipts cannot confirm a second payment.

For prompt processing on receipt, enable authenticated Google Pub/Sub push:

1. In the Google Cloud project used for Gmail API, create a topic and give `gmail-api-push@system.gserviceaccount.com` its Pub/Sub Publisher role. Set `GMAIL_PUBSUB_TOPIC` to `projects/<project>/topics/<topic>`.
2. Create a wrapped push subscription to `https://<gateway-origin>/api/gateway?action=gmail-push`. Enable push authentication and select a dedicated service account. Set `GMAIL_PUBSUB_SERVICE_ACCOUNT` to its email, `GMAIL_PUBSUB_SUBSCRIPTION` to `projects/<project>/subscriptions/<subscription>` and `GMAIL_PUBSUB_AUDIENCE` to the exact audience configured on the subscription. Grant the Pub/Sub service agent the permissions required to mint push tokens for that account.
3. Set `GMAIL_MAILBOX` to the primary Gmail address associated with the refresh token. Keep the optional `GMAIL_ALERT_LABEL_ID` restricted to incoming payment alerts to reduce unrelated notifications.
4. Run `/api/maintenance` once with the existing `CRON_SECRET` bearer to start the Gmail watch. The existing daily cron renews the watch and scans for missed notifications. Use an isolated mailbox, Vercel environment and Firebase database when testing.

Storefronts can confirm orders using the [merchant verification API](docs/API.md#verify-a-payment-before-fulfilment), or receive signed `payment.succeeded` webhooks if a merchant endpoint is configured. The push path attempts delivery after processing the alert. Confirmation timing depends on when the sender delivers the email and when Google delivers the push.

## Verification

Run `npm ci && npm test`. The tests simulate the Android and Gmail alerts, atomic order matching, browser checkout and signed webhook deliveries. Live verification requires merchant Android, Gmail and Firebase configuration.

The Android notification format and exact-amount matching follow [PayGate](https://github.com/Phloraxx/payment-api). The Gmail design uses the read-only API and amount/UTR extraction approach documented by [YouPI-PG](https://github.com/youpi-pg/YouPI-PG/blob/main/docs/OBSERVERS_SETUP.md).

## Local reservation load test

Run `node scripts/load-checkout.mjs` for a network simulation. With a local Firebase Realtime Database emulator listening on 127.0.0.1 port 9009, run `node scripts/load-checkout.mjs --emulator`. Use an isolated emulator with test-only rules. The test creates five synthetic website keys, submits 300 orders per key at once, and checks the QR, store ownership, references and persisted order IDs. It uses a new demo namespace and never contacts a live merchant, Gmail, Meta or a payment provider.

Each new reservation uses three conditional writes. Retries must keep the original site, idempotency key and body. The gateway limits concurrent reservations per function instance and returns 503 on overload. The simulation measures creation and QR generation. Emulator mode also submits synthetic Android observations, checks reference ownership, replays a duplicate and delivers signed events to mock receivers with twelve workers. These are separate stages. No bank latency or real webhook endpoint is measured. The ledger byte count covers uncompressed root responses including the duplicate check, excluding child operations and transport overhead. Vercel concurrency, network latency, Firebase throughput, email backup jobs and payment confirmation traffic affect production capacity. Bank evidence and webhook outbox updates still use a shared ledger transaction.


The gateway paces child writes to 80 per 100 ms per instance. Up to 250 concurrent observation calls share one optimistic ledger transaction. The original amount, account, reference, timing, signature and duplicate checks still apply. An ETag conflict replays the operations against the new state. There is no global limiter across Vercel instances. Watch Realtime Database downloads and stored bytes, especially when individual alerts arrive far apart. Each ledger transaction still transfers the root and cost grows with history. The emulator does not enforce Spark quotas.
