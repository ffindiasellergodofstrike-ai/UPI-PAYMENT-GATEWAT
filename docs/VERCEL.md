# Deploy the UPI gateway with Gmail verification

The gateway keeps the Android notification path and exact payable amount, including any requested paise. A valid Gmail receipt can independently confirm the same order. Only a successful confirmation updates the order to `succeeded` and triggers the merchant webhook.

## 1. Prepare Vercel

1. Use a Vercel project connected to the gateway repository with Node.js 24. Start with a separate test deployment, Firebase database, receiving account and merchant inbox. The production mailbox watch can continue serving the existing gateway during testing.
2. In **Settings → Environment Variables**, configure the matching environment using [the variable template](../.env.example). Keep the existing Firebase credentials, `PAYTM_UPI_ID`, `PAYTM_PAYEE_NAME` and gateway secrets for an existing installation. `APP_BASE_URL` is the exact HTTPS gateway origin. For Gmail-only mode, set `ANDROID_AUTO_CONFIRM=false` and `GMAIL_AUTO_CONFIRM=true`.
3. Configure a separate `CRON_SECRET` and set `GATEWAY_V2_ENABLED=true` when the environment is ready. Deploy after changing environment variables. If an external service needs to reach the preview, configure access to the Gmail push URL on that test deployment so Pub/Sub can reach it. The route itself validates the Google push identity.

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

Monitor queue failures, delayed mail and quota errors. The worker reserves up to 80 full message reads per rolling minute for its mailbox configuration. Large bursts may outlast the QR timer. Verification still requires matching GWP, merchant, amount and payment time. A successful payment commits its outbox event atomically. Check a test receipt, duplicate delivery and queue retry in staging before rollout.

Run `TEST_LOCAL_RTDB=1 npm test` with a local Realtime Database emulator listening on 127.0.0.1 port 9009 for the cross-worker lease test. The 700 and 1,500 receipt tests use simulated time, Gmail responses and in-memory orders.

## Reserved environment variables

Production placeholders for Firebase 2 (success history), 3 (webhook delivery) and 4 (monitoring) use `FIREBASE_N_DATABASE_URL`, `FIREBASE_N_CLIENT_EMAIL` and `FIREBASE_N_PRIVATE_KEY` with N replaced by the number. Use each database root HTTPS URL and its own service account. Keep `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` server-side. These values are reserved for a later migration. Filling them does not switch stores or copy payment data. Keep the original Firebase credentials in place.
