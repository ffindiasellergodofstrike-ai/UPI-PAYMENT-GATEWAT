# UPI Gateway API

Gateway origin `https://upi-payment-gatewat-lac.vercel.app`. Routes and examples describe this checkout revision. Use the configured origin for other installations.

## Storefront integration

1. In the gateway dashboard open **Websites** and add a name and HTTPS origin for each storefront. Copy each website key into that storefront's backend configuration. Rotate a key or disable a website from the same screen.
2. On the storefront server, validate the cart and create an order with the website key. Store the gateway ID, `gatewayReference`, storefront reference and exact `payableAmount`. Each website has its own credential and idempotency scope. All sites pay the configured gateway UPI account.
3. For gateway-hosted checkout, redirect the customer to `checkoutUrl` in the top-level browser page. You can pass `returnUrl` on your registered origin. After payment the link back includes `gateway_order_id`. Pass that value as `id` when verifying the result on the storefront backend.
4. For merchant-hosted checkout, render the supplied `qr`, `upiUri`, exact `payableAmount` and expiry on your own page. Use signed webhooks for updates and read status from the storefront server as a fallback. Return only the relevant state to the customer. Keep the website key on the server. Verify the order ID, storefront reference, exact amount and currency before fulfilling once.

Send the website key as `Authorization: Bearer <key>`. The legacy `GATEWAY_API_KEY` remains available to existing integrations and has no access to registered websites' orders. Registered websites can enable signed webhooks, poll status or use `verify`. ShopGarena can also receive a dedicated signed webhook for its checkout references. All JSON endpoints use `Content-Type: application/json` for bodies. The gateway rejects payloads above its 16,384-character JSON limit.

## Create a payment

`POST /api/gateway?action=create`

Required headers are `Authorization: Bearer <WEBSITE_API_KEY>` and `Idempotency-Key: <stable checkout attempt ID>`.

```bash
curl -X POST 'https://upi-payment-gatewat-lac.vercel.app/api/gateway?action=create' \
  -H "Authorization: Bearer $WEBSITE_API_KEY" \
  -H 'Idempotency-Key: A-550-attempt-1' \
  -H 'Content-Type: application/json' \
  -d '{
    "reference": "A-550",
    "amount": "550.00",
    "currency": "INR",
    "customer": {
      "name": "Test Customer",
      "mobile": "+919876543210",
      "email": "customer@example.com"
    }
  }'
```

| Field | Format |
|---|---|
| `reference` | Website A order reference of 1–100 ASCII letters, digits, underscores, hyphens, dots or colons. Use an internal order reference. |
| `amount` | INR decimal string from `"1.00"` to `"100000.00"`, with up to two decimal places |
| `currency` | `INR`; defaults to INR |
| `returnUrl` | Optional HTTPS return destination on the registered website's exact origin. Used by gateway-hosted checkout. |
| `customer.name` | Unicode name, up to 100 characters |
| `customer.mobile` | E.164 international number, or 10-digit Indian mobile beginning with 6–9. Indian numbers are stored with `+91`. |
| `customer.email` | Email address, up to 254 characters |

New storefront integrations should send all three customer fields. Existing calls may omit `customer`. When supplied, the object must include valid values for all three fields.

A successful create returns HTTP 201. A retry using the same idempotency key and the same normalized input returns HTTP 200 and the original order. Changing the amount, reference, customer details or return destination for a previously used key returns HTTP 409. Create a new attempt with a new key if the old link expired.

For a connection error, timeout or transient `502`, `503` or `504`, replay the same submission with limited retries, increasing delay and jitter. Honor `Retry-After` when present. Save the `X-Gateway-Request-Id` and `X-Vercel-Id` response headers when investigating a failure.

Example response

```json
{
  "id": "8bff2711-1c81-4fcb-9e46-e21f1f56aa10",
  "reference": "A-550",
  "gatewayReference": "GWP00000000000101",
  "requestedAmount": "550.00",
  "payableAmount": "550.00",
  "currency": "INR",
  "createdAt": 1796188200000,
  "expiresAt": 1796188500000,
  "matchUntil": 1796188500000,
  "verification": null,
  "succeededAt": null,
  "status": "pending",
  "checkoutUrl": "https://upi-payment-gatewat-lac.vercel.app/checkout.html#<order-id>.<checkout-token>",
  "upiUri": "upi://pay?pa=merchant%40paytm&pn=Example%20Merchant&am=550.00&cu=INR&tn=Order%20GWP00000000000101&tr=GWP00000000000101",
  "qr": "data:image/png;base64,<image>",
  "customer": {
    "name": "Test Customer",
    "mobile": "+919876543210",
    "email": "customer@example.com"
  }
}
```

All timestamps are Unix milliseconds. A new QR has a five-minute expiry. During that window, an active pending order includes `qr` and `upiUri`. Display the supplied `qr` image for scanning. It includes `mode=01` for ordinary QR payments. Use `upiUri` directly for the UPI app button. It omits the scan mode. Both carry the same amount, order reference and any configured [Paytm QR fields](VERCEL.md#optional-paytm-shop-qr-fields). An expired link can still show status. New orders have equal requested and payable amounts, including any fractional amount explicitly requested.

Multiple orders can share the same amount. Auto-confirmation requires a matching GWP ID, receiving account, exact amount and payment window. Notifications without the GWP ID cannot auto-confirm. Keep the original payable amount for outstanding orders created before the change.

## Read payment status

`GET /api/gateway?action=status&id=<UUID-or-GWP-reference>`

```bash
curl -G 'https://upi-payment-gatewat-lac.vercel.app/api/gateway' \
  -H "Authorization: Bearer $WEBSITE_API_KEY" \
  --data-urlencode 'action=status' \
  --data-urlencode 'id=8bff2711-1c81-4fcb-9e46-e21f1f56aa10'
```

Send the order UUID or its displayed GWP reference. Registered storefronts and ShopGarena can add `qr=1` to include `checkoutUrl` and the QR and UPI URI while the order is still payable. A standard status read returns the payment fields and `customer` for registered and direct merchant orders. Older orders without customer data return `customer: null`. `succeededAt` records when the gateway first marked the order successful. Older successful orders without that timestamp return `null`.

| Status | Meaning |
|---|---|
| `pending` | Payment reservation is active, awaiting a matching payment |
| `expired` | Unpaid checkout has passed its QR expiry. A delayed eligible alert can still update the order. |
| `succeeded` | Notification matching or a merchant check confirmed the order |
| `failed` | Merchant closed an unpaid order |

A successful order's `verification` indicates the evidence source, such as `gmail_notification`, `android_notification` or `dashboard_verified`. New orders also return `gatewayReference`, the displayed `GWP` ID embedded in the QR as `tr` and returned by Paytm as **Order ID**. The gateway checks that reference, the exact paise amount and the payment window before confirming. Provider settlement records remain available through the provider.

### Read-only bot access

Configure a dedicated production `GATEWAY_BOT_READ_KEY` of at least 32 characters
and send it in the `Authorization: Bearer <key>` header from your bot server.
The key can read payments across all storefronts. Responses include order and
storefront IDs, amounts, timestamps, status and verification source.

- Use `GET /api/gateway?action=bot-orders&id=<uuid-or-GWP-reference>` as soon as you have the QR order ID. Poll a pending payment every 5–10 seconds or use the signed success webhook on the storefront. A payment becomes `succeeded` when the gateway accepts the matching payment evidence.
- To crawl retained orders, start with `GET /api/gateway?action=bot-orders&limit=100`. Pass the returned `nextCursor` in the next request until it is null. The list is ordered by creation time and order ID. Start a fresh scan to include orders committed during a prior crawl.

## Verify a payment before fulfilment

`POST /api/gateway?action=verify` uses the same merchant bearer credential as create and status. Send values stored by the storefront when it created the gateway order. The `id` request field accepts the UUID or the displayed `gatewayReference`. The `reference` request field remains the original storefront reference. `payableAmount` is the exact amount returned by create, including any requested paise.

```bash
curl 'https://upi-payment-gatewat-lac.vercel.app/api/gateway?action=verify' \
  -H "Authorization: Bearer $WEBSITE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"id":"8bff2711-1c81-4fcb-9e46-e21f1f56aa10","reference":"A-1234","payableAmount":"550.00","currency":"INR"}'
```

Returns public payment fields and `verified`, which is true only for `succeeded`. An unknown order or an order owned by another integration returns `404`. A mismatched reference or payable amount returns `409`. Use the signed webhook to trigger verification and a status check when delivery is delayed. Continue reconciliation for expired orders if the customer already paid. Keep the bearer key on your server and fulfil once per gateway order ID.

## Close an unpaid QR

`POST /api/gateway?action=fail` closes one active pending QR before a storefront starts a replacement order. Use the same bearer credential as create and status and send `{"id":"<UUID-or-GWP-reference>","reference":"<merchant-reference>"}` for a storefront order. Check the current status first. The original order can still settle if a verified receipt identifies that QR and shows a payment entirely before cancellation. Receipts after cancellation or with a time range spanning cancellation cannot confirm a replacement by amount alone. The endpoint refuses confirmed orders and historical orders awaiting verification.

Closing removes the QR from gateway checkout responses. A customer must not be instructed to pay a closed QR, including any saved image, because a transfer to it can require manual investigation.

## Public checkout

`POST /api/gateway?action=checkout` accepts JSON `{"id":"<order ID>","token":"<token from checkoutUrl>"}`. The hosted page checks on open, once after 30 seconds while unresolved, and once at QR expiry if it is still pending. Customers can also check manually. It returns payment and QR fields without customer contact data. A checkout token grants access to the payment display for that order. Share it only as part of the customer's checkout link.

## Signed webhooks

For registered storefronts, open **Websites → Webhook**. The gateway builds the endpoint from the registered HTTPS origin plus `/api/payment-webhook`. Use the canonical public domain on port 443. Redirects are blocked.

1. Implement the receiver below on the storefront server. Paste its existing signing secret into the dashboard, or generate a distinct secret and copy it to that server before saving. Use 32–256 characters. Keep the website API key separate.
2. Select **Save & enable**. Changes take effect immediately for orders created through that website's API key. Dashboard-created links are separate. No gateway environment changes or rebuilds are required per website.
3. Return a 2xx response after processing. Deduplicate by event ID. A retry uses the current signing secret for the same site. Disable stops new events and prevents queued site deliveries while disabled. Pending deliveries can retry after re-enabling within the retry limit.

Secrets are encrypted in Firebase using a per-site key derived from the existing `GATEWAY_SIGNING_SECRET`. If that master secret changes, re-enter each website secret. The dashboard never returns stored signing secrets. Site settings override legacy ShopGarena routing for that registration, including explicit disable. Existing registrations without dashboard settings retain their previous behavior.

For direct merchant orders, set `MERCHANT_WEBHOOK_URL` and `MERCHANT_WEBHOOK_SECRET` in the gateway. The gateway sends a JSON POST containing `id` (event ID), `type`, `createdAt` and `payment`. The event type is `payment.succeeded`. The `payment` object contains order ID, reference, status, amounts, validation source and timestamps. Customer contact data is available through the authenticated status call.

Configure ShopGarena separately with `SHOP_PAYMENT_WEBHOOK_URL` and a dedicated `SHOP_PAYMENT_WEBHOOK_SECRET` shared with its backend. ShopGarena checkout references qualify when created by its legacy shop key or a registered storefront whose origin matches the endpoint origin. `SHOP_PAYMENT_WEBHOOK_SITE_ORIGINS` can add comma-separated HTTPS origins for registered aliases. ShopGarena events use the dedicated endpoint and secret. Other registered websites and the legacy merchant retain their existing delivery rules.

Headers include `X-Gateway-Timestamp` (Unix seconds), `X-Gateway-Event-Id` and `X-Gateway-Signature`. The signature is `sha256=<hex>`, computed with HMAC-SHA256 over the timestamp, a dot and the exact raw request body.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyGatewayWebhook({ rawBody, timestamp, signature, eventId, secret }) {
  if (!/^\d{10}$/.test(timestamp ?? '') ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !/^sha256=[a-f0-9]{64}$/.test(signature ?? '')) return null;

  const received = Buffer.from(signature.slice(7), 'hex');
  const expected = createHmac('sha256', secret)
    .update(timestamp + '.')
    .update(rawBody)
    .digest();
  if (!timingSafeEqual(received, expected)) return null;

  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  if (!event || event.id !== eventId) return null;
  return event;
}
```

Pass the untouched request body as a Buffer. Validate the event type and find the order in your database. Save the signed event ID and order update in one local database transaction before returning HTTP 2xx. Retries reuse the event ID. Vercel Queues retries failed deliveries and maintenance recovers due outbox records, up to 12 attempts. An HTML fallback page counts as a failed delivery even when it returns 200.

## Merchant-only and operations routes

| Route | Request and access |
|---|---|
| `POST /api/gateway?action=confirm` | Admin bearer `GATEWAY_ADMIN_KEY`, JSON `{"id":"<order ID>","reference":"<12-digit UTR>","verifiedAmount":"550.00"}`. When present, `verifiedAmount` must match the order. Check the amount and receiving account in Paytm or bank records before confirming. |
| `POST /api/gateway?action=dashboard-login` | Same-origin JSON `{"key":"<GATEWAY_ADMIN_KEY>"}`, returns an HttpOnly merchant session cookie valid for up to two hours. |
| `POST /api/gateway?action=dashboard-logout` | Same-origin POST clears the session cookie. |
| `GET /api/gateway?action=dashboard-orders` | Merchant session. Optional `status`, `search` and one-based `page` query fields. Search includes order references, UTRs and customer fields. |
| `POST /api/dashboard-export` | Same-origin merchant session. Send JSON with `report` (orders or customers) and `format` (xlsx or csv). Optional `search` and `status` work as for dashboard orders. Include both `from` and `to` as `YYYY-MM-DD` for inclusive order creation dates in IST, or omit both for all retained dates. Returns a file attachment with `X-Export-Count` across all pages. Empty selections return 404. For files over 4.5 MB, narrow the date range and retry. |
| `POST /api/gateway?action=dashboard-create` | Same-origin merchant session, create payload and `Idempotency-Key` as above. |
| `POST /api/gateway?action=dashboard-link` | Same-origin merchant session, JSON `{"id":"<order ID>"}`; returns checkout display fields. |
| `POST /api/gateway?action=dashboard-confirm` | Same-origin merchant session, JSON `{"id":"<order ID>","reference":"<12-digit UTR>","verifiedAmount":"550.00"}`. |
| `POST /api/gateway?action=dashboard-fail` | Same-origin merchant session, JSON `{"id":"<order ID>"}`; marks an unpaid order failed. |
| `POST /api/gateway?action=dashboard-recheck` | Same-origin merchant session, JSON `{"id":"<order ID>"}`; rechecks eligible legacy Android evidence. |
| `GET /api/gateway?action=dashboard-site-read&id=<site-id>` | Dashboard session. Returns saved flags and revision without secret material. An unreadable enabled secret returns 409. |
| `GET /api/gateway?action=dashboard-alerts` | Merchant dashboard session. Latest 50 Android results within 48 hours. Returns amounts, payment/phone/server timestamps, match reason and order ID when known. No raw notification text. |
| `POST /api/gateway?action=android` | Android relay only. Signs `<deviceId>.<Unix seconds>.<payload JSON string>` with `ANDROID_OBSERVER_SECRET`. Body contains `deviceId` and `payload`, the exact JSON string for the Paytm snapshot. Headers are `X-Observer-Timestamp` and `X-Observer-Signature` (hex). |
| `GET /api/gateway?action=health` | Public service check returns `ok` and `paymentsEnabled`. |
| `GET /api/maintenance` | `Authorization: Bearer <CRON_SECRET>`. Scans Gmail, renews the Gmail watch when configured, retries webhooks and cleans up expired data. |
| `POST /api/gateway?action=gmail-push` | Accepts authenticated, wrapped Google Pub/Sub notifications for the configured Gmail subscription and mailbox when `GMAIL_AUTO_CONFIRM=true`. When disabled, acknowledges push delivery without scanning the inbox. |

Common errors return JSON containing `error`.

| HTTP | Meaning |
|---|---|
| 400 | Invalid request, amount, reference or customer details |
| 401 | Invalid bearer, observer signature, checkout token or expired merchant session |
| 403 | Dashboard write from a mismatched origin |
| 404 | Order or route was not found |
| 405 | Incorrect HTTP method |
| 409 | Idempotency conflict, no available amount, or verification requires review |
| 413 | Request body exceeds the API limit |
| 500 | Unexpected gateway or database error |
| 502 | One of the maintenance tasks failed |
| 503 | Gateway is disabled, setup is incomplete, or the gateway or payment database is temporarily unavailable. For a transient failure, retry with the same idempotency key. |

## Gateway storage

The Production server stores the authoritative order in Supabase. The record includes `reference`, `requestedPaise`, `payablePaise`, optional `customer: { name, mobile, email }`, payment timestamps, `source` and `status`. Create stores `pending`. Confirmation changes the same record to `succeeded`, retaining its customer data. The app derives `expired` from the saved expiry of an unpaid order.

Firebase copies are private background projections. Use the authenticated API for current merchant status. Customer information is available in authenticated merchant responses and excluded from the QR, public checkout and webhook body.

Payment history, including expired and failed orders, remains available for authenticated lookup. Scheduled exports retain the source records.

## Garena Shop

Set a separate server-only `GARENA_SHOP_API_KEY` of at least 32 characters on the gateway and the shop. This optional credential uses the same create, status and fail endpoints, with an independent idempotency namespace. The two API keys cannot access each other's orders. The merchant dashboard remains shared. Both stores reserve amounts against the same receiving account.

The shop can read its signed webhook confirmation or poll authenticated status, adding `qr=1` when the customer reloads an active checkout. Include the original order reference with the ID when closing an unpaid QR. ShopGarena events use its dedicated webhook when configured.

For a Node storefront, import createOrderClient from scripts/create-order-client.mjs once per server process.
Pass the trusted HTTPS gateway origin and private siteKey. Call the returned function with
the persisted checkout key and order body. It returns a Fetch Response. The helper limits
concurrent creates to 24 and replays transient failures at most twice within 45 seconds.
For a lost response, reuse the same key and unchanged order. Respect Retry-After on a final error.

### Merchant bot example for Node.js

Keep `GATEWAY_BOT_READ_KEY` in your bot server's private environment. Use the
same read-only key configured on the gateway. Never give this key to customers,
embed it in a webpage or use the dashboard password in its place.

From the repository, run `node scripts/bot-orders.mjs` to count all orders.
Run `node scripts/bot-orders.mjs GWP00000000000101` with your own GWP number
to check one payment. In a server-side module you can use the same client.

```js
import { orderReader } from './scripts/bot-orders.mjs';

const reader = orderReader();
const order = await reader.get(gatewayReference);
for await (const record of reader.all()) {
  await saveByOrderId(record.id, record);
}
```

The list includes all stores. Restrict the bot's users to their own orders.
A newly scanned QR may stay pending until the matching payment notification
arrives. Read the same ID again for updates. Use the signed success webhook
or the storefront verification endpoint before fulfilment.
