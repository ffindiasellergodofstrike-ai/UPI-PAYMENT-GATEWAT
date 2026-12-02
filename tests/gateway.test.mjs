import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateway } from '../api/gateway.js';
import { androidAlert, gmailAlert } from '../server/alerts.mjs';
import { pollGmail } from '../server/gmail.mjs';
import { mac } from '../server/config.mjs';
import { amountPaise, digest, paymentStore, reserve, view } from '../server/payments.mjs';
import { retryEvents, sendEvent } from '../server/webhooks.mjs';

const config = {
  vpa: 'merchant@paytm', name: 'Website A', origin: 'https://gateway.example.test',
  account: 'test-account', webhookUrl: 'https://store.example.test/webhook', autoConfirm: false
};
const now = Date.parse('2026-08-27T13:08:25.000Z');
const key = 'test-only-merchant-key-of-sufficient-length';
Object.assign(process.env, {
  GATEWAY_V2_ENABLED: 'true', GATEWAY_API_KEY: key, GATEWAY_ADMIN_KEY: 'admin-' + key,
  GATEWAY_SIGNING_SECRET: 'checkout-' + key, MERCHANT_WEBHOOK_SECRET: 'webhook-' + key,
  ANDROID_DEVICE_ID: 'android-test', ANDROID_OBSERVER_SECRET: 'observer-' + key, CRON_SECRET: 'cron-' + key
});

function memoryDatabase() {
  let data = {};
  let version = 0;
  const get = async path => {
    const value = path.split('/').reduce((obj, key) => obj?.[key], data);
    return value == null ? null : structuredClone(value);
  };
  return {
    get,
    async transaction(path, mutate) {
      for (;;) {
        const previous = version;
        const value = await get(path);
        const next = mutate(value);
        if (next === undefined) return { changed: false, value };
        await Promise.resolve();
        if (version !== previous) continue;
        const keys = path.split('/');
        const key = keys.pop();
        const parent = keys.reduce((obj, piece) => obj[piece] ??= {}, data);
        parent[key] = structuredClone(next);
        version++;
        return { changed: true, value: next };
      }
    }
  };
}

function orderInput(key, date = now - 180_000) {
  return { key, reference: 'A-1234', amount: 55000, now: date };
}

function snapshot(amount, overrides = {}) {
  return {
    packageName: 'com.paytm.business', id: 'a'.repeat(64), postedAt: now,
    title: 'Payment Received on Paytm',
    text: '₹' + amount + ' Received from Test User\nReceived on 27 Aug 2026 06:38 PM',
    ...overrides
  };
}

const paidAlert = (order, overrides = {}) => ({
  source: 'android', eventId: 'device:event-1', reference: null, amountPaise: order.payablePaise,
  occurredAt: now, precisionMs: 1, ...overrides
});

test('QR uses exact payable paise, repeat creation is stable and two orders never reserve the same amount', async () => {
  const store = paymentStore(config, memoryDatabase());
  const [one, two, duplicate] = await Promise.all([
    store.create(orderInput('one')), store.create(orderInput('two')), store.create(orderInput('one'))
  ]);
  assert.notEqual(one.order.payablePaise, two.order.payablePaise);
  assert.equal(one.order.id, duplicate.order.id);
  assert.equal(Number(one.created) + Number(duplicate.created), 1);
  assert.equal(view(one.order, now).requestedAmount, '550.00');
  await assert.rejects(store.create({ ...orderInput('one'), amount: 55100 }), { status: 409 });
  assert.throws(() => amountPaise('550.001'), { status: 400 });
});

test('reserved amount is quarantined after expiry', () => {
  const request = { amount: 55000, key: 'a', fingerprint: 'a', account: 'a', start: 29, now, id: 'a' };
  const first = reserve(null, request);
  assert.equal(first.state.orders.a.payablePaise, 55030);
  const next = reserve(first.state, { ...request, key: 'b', id: 'b', now: now + 16 * 60_000 });
  assert.equal(next.state.orders.b.payablePaise, 55031);
  const later = reserve(next.state, { ...request, key: 'c', id: 'c', now: now + 90_000_000 });
  assert.equal(later.state.orders.c.payablePaise, 55030);
});

test('actual-format Paytm notification matches, incorrect package and non-credit texts are rejected', () => {
  const accepted = androidAlert(snapshot('550.30'), 'device');
  assert.equal(accepted.amountPaise, 55030);
  assert.equal(accepted.occurredAt, now);
  assert.equal(accepted.precisionMs, 1);
  assert.equal(accepted.postTimeOnly, false);
  assert.equal(androidAlert(snapshot('550.00'), 'device'), null);
  assert.equal(androidAlert(snapshot('550.30', { packageName: 'net.one97.paytm' }), 'device'), null);
  assert.equal(androidAlert(snapshot('550.30', { text: 'Refund of ₹550.30 received' }), 'device'), null);
  assert.equal(androidAlert(snapshot('550.30', { text: '₹550.30 Received from Test User' }), 'device').postTimeOnly, true);
  assert.equal(androidAlert(snapshot('550.30', { postedAt: now + 90_000 }), 'device').precisionMs, 60_000);
});

test('Gmail requires Google DMARC pass, allowlisted sender, amount and UTR', () => {
  const allowed = ['test@paytm.example'];
  const message = {
    id: 'email1', internalDate: String(now),
    payload: {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/html', body: { data: 'ignored' } },
        { mimeType: 'text/plain', body: { data: Buffer.from('₹550.30 credited. UTR: 123456789012').toString('base64url') } }
      ],
      headers: [
        { name: 'From', value: 'Paytm <test@paytm.example>' },
        { name: 'Subject', value: 'Payment received' },
        { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass; dmarc=pass (p=REJECT) header.from=paytm.example' }
      ]
    }
  };
  const alert = gmailAlert(message, allowed);
  assert.equal(alert.amountPaise, 55030);
  assert.equal(alert.reference, '123456789012');
  assert.equal(gmailAlert(message, []), null);
  message.payload.headers[2].value = 'mx.google.com; dmarc=fail header.from=paytm.example';
  assert.equal(gmailAlert(message, allowed), null);
});


test('Gmail API scan uses OAuth, records matching evidence and skips known message IDs', async () => {
  const store = paymentStore(config, memoryDatabase());
  const { order } = await store.create(orderInput('gmail-order'));
  const sender = 'mail@payments.example';
  const env = { GMAIL_CLIENT_ID: 'test-id', GMAIL_CLIENT_SECRET: 'test-secret',
    GMAIL_REFRESH_TOKEN: 'test-refresh', GMAIL_ALERT_SENDERS: sender, GMAIL_ALERT_LABEL_ID: 'Label_24' };
  const old = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  let reads = 0;
  const fetcher = async (target, options) => {
    const url = new URL(target);
    if (url.hostname === 'oauth2.googleapis.com') {
      assert.equal(options.body.get('refresh_token'), 'test-refresh');
      return { ok: true, json: async () => ({ access_token: 'access' }) };
    }
    assert.equal(options.headers.authorization, 'Bearer access');
    if (url.searchParams.has('q')) {
      assert.match(url.searchParams.get('q'), /from:mail@payments.example/);
      assert.equal(url.searchParams.get('labelIds'), 'Label_24');
      return { ok: true, json: async () => ({ messages: [{ id: 'm1' }] }) };
    }
    assert.match(url.pathname, /\/m1$/);
    reads++;
    const text = '₹' + view(order, now).payableAmount + ' credited. UTR: 123456789012';
    return { ok: true, json: async () => ({
      id: 'm1', internalDate: String(now),
      payload: { mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') },
        headers: [
          { name: 'From', value: sender },
          { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=payments.example' }
        ] }
    }) };
  };
  try {
    const result = await pollGmail(store, now, fetcher);
    assert.equal(result.observed, 1);
    assert.equal((await store.get(order.id)).verification, 'gmail_notification');
    assert.equal((await pollGmail(store, now + 60_000, fetcher)).fetched, 0);
    assert.equal(reads, 1);
  } finally {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('verification and webhook state are atomic, duplicate events and reused UTRs do not pay twice', async () => {
  const store = paymentStore(config, memoryDatabase());
  const a = (await store.create(orderInput('a'))).order;
  const b = (await store.create(orderInput('b'))).order;
  const android = paidAlert(a);
  const [first, duplicate] = await Promise.all([store.observe(android, now), store.observe(android, now)]);
  assert.deepEqual(first, duplicate);
  assert.equal(first.result, 'detected');
  assert.equal(Object.keys(await store.outbox()).length, 1);

  const reference = '123456789012';
  const gmail = paidAlert(a, { source: 'gmail', eventId: 'mail-1', reference });
  await store.observe(gmail, now);
  assert.equal((await store.get(a.id)).observedReference, reference);
  assert.equal((await store.observe({ ...gmail, amountPaise: b.payablePaise, eventId: 'mail-2' }, now)).result, 'conflict');
  assert.equal((await store.observe(paidAlert(b, { eventId: 'old', occurredAt: now - 300_000 }), now)).result, 'unmatched');
  assert.equal((await store.confirm(a.id, reference, now)).verification, 'dashboard_verified');
  await assert.rejects(store.confirm(b.id, reference, now), { status: 409 });
  assert.equal(Object.keys(await store.outbox()).length, 2);
});

test('Android automatic success is opt-in and requires explicit matching timestamp', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const order = (await store.create(orderInput('order'))).order;
  const first = await store.observe(paidAlert(order, { postTimeOnly: true }), now);
  assert.equal(first.result, 'detected');
  const second = await store.observe(paidAlert(order, { eventId: 'device:event-2', postTimeOnly: false }), now);
  assert.equal(second.result, 'succeeded');
  assert.equal((await store.get(order.id)).verification, 'android_notification');
  assert.equal((await store.confirm(order.id, '123456789012', now)).verification, 'dashboard_verified');
  assert.equal(Object.keys(await store.outbox()).length, 2);
});

test('signed webhook is leased, retries keep same event ID and successful deliveries stop retrying', async () => {
  const store = paymentStore(config, memoryDatabase());
  const { order } = await store.create(orderInput('order'));
  const { eventId } = await store.observe(paidAlert(order), now);
  let calls = 0;
  const fetcher = async (url, options) => {
    assert.equal(url, config.webhookUrl);
    assert.equal(options.redirect, 'error');
    const { headers, body } = options;
    assert.equal(headers['x-gateway-event-id'], eventId);
    assert.equal(headers['x-gateway-signature'],
      'sha256=' + mac(process.env.MERCHANT_WEBHOOK_SECRET, headers['x-gateway-timestamp'] + '.' + body));
    assert.equal(JSON.parse(body).type, 'payment.detected');
    return { ok: ++calls === 2 };
  };
  await Promise.all([sendEvent(store, config, eventId, now, fetcher), sendEvent(store, config, eventId, now, fetcher)]);
  assert.equal(calls, 1);
  await sendEvent(store, config, eventId, now + 59_999, fetcher);
  assert.equal(calls, 1);
  await sendEvent(store, config, eventId, now + 60_000, fetcher);
  await retryEvents(store, config, now + 180_000);
  assert.equal(calls, 2);
  assert.equal((await store.outbox())[eventId].deliveredAt, now + 60_000);
});

function request(handler, action, method, { body, headers = {}, id } = {}) {
  let status;
  const responseHeaders = {};
  return handler({ method, query: { action, id }, body, headers }, {
    setHeader(key, value) { responseHeaders[key] = value; },
    status(code) { status = code; return this; },
    json(json) { return { status, json, headers: responseHeaders }; }
  });
}

test('storefront creates QR, polls, opens checkout and receives signed Android observation', async () => {
  const store = paymentStore(config, memoryDatabase());
  const sent = [];
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => config,
    sendEvent: async (_s, _c, eventId) => sent.push(eventId)
  });
  const headers = { authorization: 'Bearer ' + key, 'idempotency-key': 'merchant-55' };
  const create = await request(handler, 'create', 'POST', {
    headers, body: { reference: 'A-550', amount: '550.00' }
  });
  assert.equal(create.status, 201);
  const { id, upiUri, qr, payableAmount, checkoutUrl } = create.json;
  assert.match(qr, /^data:image\/png;base64,/);
  assert.equal(new URL(upiUri).searchParams.get('am'), payableAmount);
  assert.equal(new URL(upiUri).searchParams.get('pa'), config.vpa);
  const [, checkoutToken] = new URL(checkoutUrl).hash.slice(1).split('.');
  assert.equal((await request(handler, 'checkout', 'POST', { body: { id, token: 'invalid' } })).status, 401);
  assert.equal((await request(handler, 'checkout', 'POST', { body: { id, token: checkoutToken } })).json.status, 'pending');

  const timestamp = String(Math.floor(Date.now() / 1000));
  const input = JSON.stringify(snapshot(payableAmount, {
    postedAt: Date.now(), text: '₹' + payableAmount + ' Received from Test User'
  }));
  const deviceId = 'android-test';
  const body = { deviceId, payload: input };
  const auth = {
    'x-observer-timestamp': timestamp,
    'x-observer-signature': mac(process.env.ANDROID_OBSERVER_SECRET, deviceId + '.' + timestamp + '.' + input)
  };
  assert.equal((await request(handler, 'android', 'POST', { body })).status, 401);
  const result = await request(handler, 'android', 'POST', { body, headers: auth });
  assert.equal(result.json.result, 'detected');
  assert.equal(sent[0], digest(id + ':payment.detected'));
  assert.equal((await request(handler, 'status', 'GET', { headers, id })).json.status, 'detected');
});

test('merchant dashboard uses a private session, creates a QR, and verifies a matching UTR and amount', async () => {
  const store = paymentStore(config, memoryDatabase());
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => config, sendEvent: async () => {}
  });
  const browser = { host: 'gateway.example.test', origin: 'https://gateway.example.test' };
  const credentials = { key: 'admin-' + key };
  assert.equal((await request(handler, 'dashboard-orders', 'GET')).status, 401);
  assert.equal((await request(handler, 'dashboard-login', 'POST', { headers: browser, body: { key } })).status, 401);
  assert.equal((await request(handler, 'dashboard-login', 'POST', { headers: { ...browser, origin: 'https://other.example.test' }, body: credentials })).status, 403);
  const login = await request(handler, 'dashboard-login', 'POST', { headers: browser, body: credentials });
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'], /; Secure; HttpOnly; SameSite=Strict$/);
  const session = { ...browser, cookie: login.headers['set-cookie'].split(';')[0] };
  const created = await request(handler, 'dashboard-create', 'POST', {
    headers: { ...session, 'idempotency-key': 'new-dashboard-order' }, body: { amount: '550.00', reference: 'TEST-1' }
  });
  assert.equal(created.status, 201);
  assert.match(created.json.qr, /^data:image\/png;base64,/);
  const id = created.json.id;
  const list = await request(handler, 'dashboard-orders', 'GET', { headers: session });
  assert.equal(list.json.orders[0].source, 'dashboard');
  assert.equal(list.json.counts.pending, 1);
  assert.equal((await request(handler, 'dashboard-link', 'POST', { headers: session, body: { id } })).json.checkoutUrl, created.json.checkoutUrl);

  const verify = { id, reference: '111111111111', verifiedAmount: '1.00' };
  assert.equal((await request(handler, 'dashboard-confirm', 'POST', { headers: session, body: verify })).status, 409);
  verify.verifiedAmount = created.json.payableAmount;
  const confirmed = await request(handler, 'dashboard-confirm', 'POST', { headers: session, body: verify });
  assert.equal(confirmed.json.verification, 'dashboard_verified');
  const refreshed = await request(handler, 'dashboard-orders', 'GET', { headers: session });
  assert.equal(refreshed.json.collectedAmount, verify.verifiedAmount);
  assert.equal(refreshed.json.orders[0].utr, verify.reference);
  assert.equal((await request(handler, 'dashboard-fail', 'POST', { headers: session, body: { id } })).status, 409);
  const logout = await request(handler, 'dashboard-logout', 'POST', { headers: session, body: {} });
  assert.match(logout.headers['set-cookie'], /Max-Age=0/);
});

test('maintenance deletes expired and failed unpaid orders after retention and always keeps successful or detected records', async () => {
  const store = paymentStore(config, memoryDatabase());
  const oldTime = now - 12 * 86_400_000;
  const expired = (await store.create(orderInput('expired', oldTime))).order;
  const failed = (await store.create(orderInput('failed', oldTime))).order;
  const succeeded = (await store.create(orderInput('succeeded', oldTime))).order;
  const detected = (await store.create(orderInput('detected', oldTime))).order;
  const pending = (await store.create(orderInput('pending', now))).order;
  await store.fail(failed.id, oldTime + 180_000);
  await store.confirm(succeeded.id, '222222222222', oldTime + 180_000);
  await store.observe(paidAlert(detected, { occurredAt: oldTime + 180_000 }), oldTime + 180_000);
  const late = now + 90 * 86_400_000;
  for (const [id, event] of Object.entries(await store.outbox())) {
    await store.event(id, () => ({ ...event, deliveredAt: oldTime + 180_000 }));
  }
  await store.maintain(now);
  assert.equal(await store.get(expired.id), null);
  assert.equal(await store.get(failed.id), null);
  assert.equal((await store.get(pending.id)).status, 'pending');
  await store.maintain(late);
  assert.equal((await store.get(succeeded.id)).status, 'succeeded');
  assert.equal((await store.get(detected.id)).status, 'detected');
});
