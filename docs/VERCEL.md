# Deploy the UPI gateway with Gmail verification

The gateway keeps the Android notification path and exact payable amount, including any requested paise. A valid Gmail receipt can independently confirm the same order. Only a successful confirmation updates the order to `succeeded` and triggers the merchant webhook.

## 1. Prepare Vercel

1. Use a Vercel project connected to the gateway repository with Node.js 24. Start with a separate test deployment, Firebase database, receiving account and merchant inbox. The production mailbox watch can continue serving the existing gateway during testing.
2. In **Settings → Environment Variables**, configure the matching environment using [the variable template](../.env.example). Keep the existing Firebase credentials, `PAYTM_UPI_ID`, `PAYTM_PAYEE_NAME` and gateway secrets for an existing installation. `APP_BASE_URL` is the exact HTTPS gateway origin. For Gmail-only mode, set `ANDROID_AUTO_CONFIRM=false` and `GMAIL_AUTO_CONFIRM=true`.
3. Configure a separate `CRON_SECRET` and set `GATEWAY_V2_ENABLED=true` when the environment is ready. Deploy after changing environment variables. If an external service needs to reach the preview, configure access to the Gmail push URL on that test deployment so Pub/Sub can reach it. The route itself validates the Google push identity.

### Optional Paytm shop QR fields

For a matching `paytmqr<ID>@paytm` receiving address, set `PAYTM_QR_FIELDS` to the three merchant fields from its Paytm Business QR. An example with a fictitious ID is `mc=5499&orgid=000000&paytmqr=STORE123` for `paytmqrstore123@paytm`. Preserve leading zeroes and use the category assigned to your own merchant. Clear or replace the setting when changing accounts. Production builds validate the fields against the configured UPI ID.

Leave the setting empty to use the original order URI. The gateway keeps the configured name, exact amount and GWP reference. It rejects additional fields, including a static QR's `mode` and `sign`. A signed checkout requires a provider-issued payload for that order.

## 2. Authorize read-only Gmail access

1. In Google Cloud, enable **Gmail API** and **Pub/Sub**. Configure the Google OAuth consent screen for the account that receives Paytm payment emails.
2. In **Google Auth Platform → Clients**, create a **Web application** OAuth client and copy its client ID and client secret. Use an OAuth authorization-code flow with offline access and scope `https://www.googleapis.com/auth/gmail.readonly`. For a one-time setup with [Google OAuth Playground](https://developers.google.com/oauthplayground), register `https://developers.google.com/oauthplayground` as an authorized redirect URI. In the Playground settings select **Use your own OAuth credentials**, paste the two OAuth client values there, authorize the Gmail read-only scope with the merchant mailbox, then exchange the authorization code and copy the refresh token into Vercel. A consent screen in Testing can issue refresh tokens that expire after seven days, so use an appropriate consent configuration for a continuously running gateway.
3. Add `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN` in Vercel. Set `GMAIL_MAILBOX` to the actual mailbox address. Under Gmail **Show original**, read the exact Paytm sender email and enter it in `GMAIL_ALERT_SENDERS`. Set `GMAIL_PAYTM_MERCHANT_NAME` to the receipt's **In Account of** value if it differs from `PAYTM_PAYEE_NAME`. Set `GMAIL_AUTO_CONFIRM=true` for the test environment. Optionally set `GMAIL_ALERT_LABEL_ID` to a Gmail label that receives Paytm credit emails.

## 3. Enable immediate inbox notifications

1. Create a Pub/Sub topic in the same Google Cloud project. Grant **Pub/Sub Publisher** on that topic to `gmail-api-push@system.gserviceaccount.com`. Set `GMAIL_PUBSUB_TOPIC` to its full resource name.
2. Create a **wrapped** push subscription pointing to `https://<gateway-origin>/api/gateway?action=gmail-push`. Enable authentication and select a dedicated service account. Grant the Pub/Sub service agent the permission to mint OpenID Connect tokens on behalf of that service account.
3. Set `GMAIL_PUBSUB_SUBSCRIPTION` to the subscription resource name and `GMAIL_PUBSUB_SERVICE_ACCOUNT` to the push service account email. Set `GMAIL_PUBSUB_AUDIENCE` to the exact audience you configured in Pub/Sub.
4. After deploying, call the maintenance endpoint once to register the Gmail watch. A successful configured response includes `gmailWatch.enabled: true` and a future `expiresAt` timestamp.

```bash
curl --fail-with-body "$GATEWAY_ORIGIN/api/maintenance" \
  -H "Authorization: Bearer $CRON_SECRET"
```

The included daily Vercel cron renews the watch and provides a fallback scan. Gmail push enqueues an incremental scan after notification authentication. For retries between daily runs, use a plan that supports more frequent cron or call maintenance from a trusted scheduler. Set Vercel and Pub/Sub monitoring for failed requests so an expired watch or lost OAuth access is visible.

## 4. Connect and test the storefront

1. From the storefront backend, call `POST /api/gateway?action=create`, save the returned gateway order ID, storefront reference and exact `payableAmount`, then render the returned QR on the storefront or redirect to `checkoutUrl`. Keep the API bearer credential on the backend.
2. Use signed webhooks for normal updates. If the connection fails, check `GET /api/gateway?action=status&id=<uuid>` after 30 seconds. To verify an order before fulfilment, call `POST /api/gateway?action=verify` with the stored ID, reference, exact amount and currency. Use bounded retries on network errors and fulfil only once after `succeeded` or `verified: true`.
3. For a registered site, use **Websites → Webhook → Save & enable** and **Check saved status**. Only for legacy direct merchant orders, set `MERCHANT_WEBHOOK_URL` and `MERCHANT_WEBHOOK_SECRET`. The storefront should authenticate the signed raw body, store the event ID, and apply the order update idempotently. See the [API guide](API.md#signed-webhooks).
4. For Gmail-only testing leave Android disabled. Test an authorized staging receipt and a redelivery. Compare the test Paytm email **Order ID** to the `GWP` ID shown in checkout and confirm the status endpoint and webhook both report the exact payable amount. After redelivery, check that the same payment produced one success event.

A checkout can expire before an email arrives. A delayed trusted receipt can still confirm the original order when its recorded payment time fits the reserved QR window. Match results that cannot establish an exact eligible payment leave the order unpaid.

## Switch verification sources

Set `ANDROID_AUTO_CONFIRM=false` to ignore Android observer requests before recording any evidence. The app can stay installed on an unrooted phone. If you enable it later, set `ANDROID_AUTO_CONFIRM=true` and configure `ANDROID_DEVICE_ID` and `ANDROID_OBSERVER_SECRET` to match the app.

Set `GMAIL_AUTO_CONFIRM=false` to pause Gmail push processing, scheduled mailbox scans and watch renewal. To resume Gmail, set it to `true`, redeploy and run `/api/maintenance` to register or renew the watch. Vercel applies flag changes to the next deployment.

Both sources update the same Firebase order. A transaction commits success and its webhook together, so a second valid signal for that order cannot create another success event.

## Shared Gmail recovery

The authenticated push handler acknowledges the notification after Vercel Queues accepts a mailbox job. Keep the `gmail-backups` trigger enabled. The gateway schedules shared three-minute recovery slots through the first slot after QR expiry. Customer status and checkout reads do not start Gmail scans. Daily maintenance still renews the watch and schedules recovery.

The first run snapshots the mailbox history ID and scans the preceding 24 hours with pagination. Subsequent runs follow Gmail History, including label additions. Progress and a worker lease live in the original RTDB under `upigateway/gmailSync`, outside the payment ledger. A stale history ID restarts a bounded 24-hour search. Reconcile older gaps manually. No API key, message body or token for Gmail authentication is stored in the cursor.

Monitor queue failures, delayed mail and quota errors. The worker reserves up to 80 full message reads per rolling minute for its mailbox configuration. Large bursts may outlast the QR timer. Verification still requires matching GWP, merchant, amount and payment time. A successful payment commits its outbox event atomically. The Gmail worker hands off webhook delivery to `payment-webhook-retries` so a slow merchant cannot stall the mailbox scan. Check a test receipt, duplicate delivery and queue retry in staging before rollout.

Run `TEST_LOCAL_RTDB=1 npm test` with a local Realtime Database emulator listening on 127.0.0.1 port 9009 for the cross-worker lease test. The 700 and 1,500 receipt tests use simulated time, Gmail responses and in-memory orders.

## Supabase and four Firebase databases

Production defaults to Supabase. Keep the original Firebase ledger as a snapshot only. Local development defaults to Firebase. Production builds run `scripts/check-storage.mjs` after unit tests. It writes and reads one health timestamp in each database and exercises a transient Supabase row. A missing connection or repeated RTDB root blocks deployment. An administrator can repeat the check with POST `/api/gateway?action=storage-check` and the gateway admin bearer. The response contains booleans only.

Use the original Firebase credentials and three additional sets of `FIREBASE_N_DATABASE_URL`, `FIREBASE_N_CLIENT_EMAIL`, `FIREBASE_N_PRIVATE_KEY` for N = 2, 3 and 4. Configure private server-only RTDB rules. For Supabase set the project root HTTPS `SUPABASE_URL` and server-side `SUPABASE_SERVICE_ROLE_KEY`. Apply the SQL in `supabase/migrations` to the dedicated project. Use neither the public anon key nor a browser key.

In Supabase mode the indexed rows hold the authoritative order, customer metadata for recovery, idempotency and reference claims, site settings, Gmail cursor, alerts and durable webhook outbox. Confirmation writes all changed rows atomically and checks the revisions of the records used for matching. A failed Supabase call stops the operation. Never silently switch to the old ledger.

Apply the atomic checkout reservation migration before deploying an updated gateway. The build checks that the new reservation RPC is available and the ledger is ready. It reuses the existing tables and keys, so rollback to the previous application does not require a data migration. For checkout incidents, filter Vercel logs for `gateway.create`. The structured entries have request IDs, queue wait, reservation time, QR CPU time and classified errors. Set `GATEWAY_TRACE_CREATES=true` on an isolated preview to log every create.

Firebase 1 holds pending and failed copies, Firebase 2 receives successful order details, Firebase 3 receives webhook delivery metadata and Firebase 4 stores the latest Gmail and maintenance health. Copies use separate paths under `upigateway` and revision checks. A success overwrites the pending copy with an archive marker only after the success copy is saved. Keep the `gateway-storage-projections` trigger enabled to drain dirty rows in batches. A failed projection remains dirty until a retry succeeds. Daily maintenance drains dirty rows and keeps order history, alerts and delivery records. Monitor dirty backlog, retained indexes, customer history, Firebase storage and traffic. The paid history and projections require a retention and archival policy before sustained use.

### Separate cutover

1. Take a secure backup of the current ledger. Stop all writes, drain requests, pause background consumers and hold incoming notifications for replay. Ensure every instance uses the same deployment. Do not cut over during active QR sessions.
2. In a trusted server environment with all server secrets loaded, run `node scripts/migrate-ledger.mjs --writers-stopped`. It copies and verifies the original data and checks for source changes. It leaves the original untouched and writes a readiness marker only after verification. Resolve conflicts before switching.
3. Set `GATEWAY_STORAGE_MODE=supabase`, redeploy, verify a known order and reconcile held receipts before reopening checkout. Run maintenance until copies have caught up. After the first new write, rollback requires reconciling both ledgers while writes are stopped.
4. For isolated integration tests use a disposable PostgREST instance with the schema applied and a local test role on 127.0.0.1:3180 and a local Firebase emulator on 127.0.0.1:9009. Run `TEST_LOCAL_STORAGE=1 TEST_LOCAL_RTDB=1 npm test`. Add `TEST_STORAGE_BURST=900 TEST_STORAGE_CONCURRENCY=48` to drive the actual create handler for five stores with bounded concurrency and confirm those orders with parsed Gmail evidence. Use up to 1,500 test orders. Never point these tests at production.

### Concurrent checkout

Apply the service-only reserve_batch migration after atomic_checkout_reservation.
Up to 16 creates on the same instance share one RPC over a 6 ms window.
The single-order RPC remains available for small volumes and a bounded retry.
The local queue allows 48 active reservations and at most 1,600 waiting for 11 seconds.
It is not a global capacity guarantee. Keep the same Idempotency-Key and body
when retrying a lost response or a transient 502/503. Respect Retry-After.

### Daily private reports and retention

The gateway keeps payment history searchable after QR expiry and after export.
Apply `20261230140000_preserve_order_history.sql` after the older migrations to
disable the former database deletion function for old deployments as well.
The current app never calls it. The migration preserves existing records and
does not reconstruct data already removed. Keep old workbooks private.

At 02:00 IST (subject to cron jitter), the authenticated `/api/archive` job
queues spreadsheet reconciliation and a sweep for outstanding handoffs. Keep the
`daily-reports` consumer enabled. The nightly report processes up to 2,500 source
orders per invocation. Both jobs queue continuations for remaining pages.

### Private order history in Google Sheets

Apply `20261230174907_sheet_handoff_and_bot_orders.sql` before deploying this
revision. Orders are immediately readable from Supabase. New orders become
eligible for the Sheet ten minutes after creation. A delayed Vercel Queue job
runs the handoff, and the nightly sweep recovers eligible rows if a publish
fails. Queue delays and provider retries can add time. Late confirmations update
the same Sheet row. Each worker acknowledges the exact revision written to Sheets.
Supabase retains payment history so a delayed Paytm receipt, bot lookup or
idempotent retry can still use the original order.

1. Create a dedicated spreadsheet in the merchant's Google account with General access set to Restricted. Give Editor access only to the selected gateway service account. Enable the Google Sheets API in the account's Cloud project. No public link or additional Gmail scope is needed.
2. In the server's Production environment, set `GOOGLE_SHEETS_FILE_ID` to the file ID between `/d/` and `/edit`. Set `GOOGLE_SHEETS_ACCOUNT_EMAIL` to the exact email of the configured Firebase identity with access. If omitted, `GOOGLE_SHEETS_ACCOUNT_INDEX` selects the configured identity by number from 1 to 4. Redeploy. Leave the file ID unset to pause reporting without affecting payment processing.
3. The report workers create an `Orders YYYY-MM` tab per IST creation month. Use filter views for personal sorting. Keep these tabs dedicated to the exporter. Avoid changing headers or editing the Order ID column. The immutable ID in column E identifies the row, even for orders of the same amount. The 16 columns follow the dashboard order report. Untrusted text is sent as literal cell values. No QR payload, authentication keys or mailbox messages are exported.
4. After the first run, compare retained orders through the previous day with the report. A missing Editor grant, disabled API, quota error or ambiguous header/ID stalls only this destination. Fix the issue and allow queued retries to resume. A new file ID starts a fresh backfill of all retained orders. Monitor file size and access. Keep previous files restricted.

For a full reconciliation, prepare a monthly tab with one frozen header row matching the Orders export. Set `GOOGLE_SHEETS_IMPORT_COMMIT` to the exact production Git commit SHA before deploying it. After storage checks pass the build checks write access, compares every retained order including today, writes new or changed rows and reads back all 16 fields. It keeps rows that only exist in the file. The daily worker shares the same lock and keeps its original progress so it can pick up later changes. A failed import leaves checkout available. The flag does nothing on other commits.

The dashboard and verification service always use the payment ledger. Spreadsheet edits cannot approve, reject or remove payments. Report jobs accept no caller-supplied spreadsheet IDs, customer values or URLs.
