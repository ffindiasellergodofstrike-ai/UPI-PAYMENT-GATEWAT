# Private gateway deployment

This application is a single-merchant UPI checkout built around UPIPay's original Paytm checksum utilities and official Paytm merchant APIs. It does not read notifications, accept UTRs as proof, or use unofficial merchant login endpoints. The original SDK and MIT notice remain unchanged.

## Configuration
1. Create a Firebase Realtime Database (locked mode). Publish the rules in database.rules.json, merging carefully if you use an existing database. The application uses a dedicated service account with Realtime Database permissions via Google OAuth; never make the database public.
2. From Firebase project settings > Service accounts, generate a private key for an appropriately scoped service account. Set FIREBASE_DATABASE_URL, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY in Vercel (the latter two correspond to client_email and private_key).
3. Set PAYTM_MERCHANT_ID, PAYTM_MERCHANT_KEY, PAYMENT_ENV=sandbox and PAYTM_WEBSITE=WEBSTAGING (use the website name approved by Paytm). Set APP_BASE_URL to the production HTTPS origin.
4. Generate three separate strong random values (e.g. `openssl rand -hex 32` three times) for GATEWAY_ADMIN_TOKEN, GATEWAY_API_KEY and GATEWAY_SIGNING_SECRET. Keep them server-side. Never commit real values. The admin token is entered on the homepage. The API key is used by the merchant's backend. Changing the signing secret invalidates existing checkout links.
5. Redeploy, sign in, verify database connectivity and configure Paytm sandbox credentials. Set PAYMENTS_ENABLED=true only for authorized testing. Test a sandbox payment before switching to production credentials and environment. Ordinary Soundbox/QR merchant credentials alone do not establish access to the initiate transaction and order status APIs. The provider may require activation.
6. Register callback URL: APP_BASE_URL/api/gateway?action=callback. Configure UPI payment acceptance with Paytm.

## API
JSON POST requests with Authorization: Bearer GATEWAY_API_KEY. Create: /api/gateway?action=create with {"reference":"ORDER-1001","amount":9900}. The amount is integer paise, 100 to 10000000. Always calculate amount on the merchant backend from its trusted catalog, never from an untrusted browser. References are unique within a payment environment and repeated create requests return the existing order (conflicting amounts are rejected). Redirect customer to checkoutUrl. The 15-minute link validity controls starting a payment, not whether a late payment can be reconciled.
Status: /api/gateway?action=status with {"id":"UPI_..."}; only fulfil a matching SUCCESS result in production. Repeated status checks are throttled per order. The signed Paytm callback triggers authoritative status reconciliation; the checkout page also polls. Your merchant backend should poll the status endpoint and record fulfilment idempotently; no outbound merchant webhook or refunds UI is implemented yet. Do not fulfil sandbox orders. No customer card, PIN or OTP is collected.

Firebase stores checkout sessions in private database paths. Use a dedicated database; keep backup and retention policies appropriate to your business. The dashboard lists the latest 100 records, not lifetime totals. Deployment readiness is not proof of live payment success.
