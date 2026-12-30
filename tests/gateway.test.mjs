import { scheduleBackups } from '../server/backups.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { gateway } from '../api/gateway.js';
import { androidAlert, gmailAlert } from '../server/alerts.mjs';
import { pollGmail, requireGmailPush, watchGmail } from '../server/gmail.mjs';
import { mac, paytmQrFields } from '../server/config.mjs';
import { qrDataUrl } from '../server/qr.mjs';
import { amountPaise, digest, paymentStore, reserve, view } from '../server/payments.mjs';
import { queueVerifiedEvents, retryEvents, sendEvent, sendQueuedEvent, scheduleRetry } from '../server/webhooks.mjs';
import { postSiteHook } from '../server/site-hooks.mjs';

const config = {
  vpa: 'merchant@paytm', name: 'Website A', origin: 'https://gateway.example.test',
  account: 'test-account', webhookUrl: 'https://store.example.test/webhook', autoConfirm: false
};
const now = Date.parse('2026-08-27T13:08:25.000Z');
const key = 'test-only-merchant-key-of-sufficient-length';
Object.assign(process.env, {
  GATEWAY_V2_ENABLED: 'true', GATEWAY_API_KEY: key, GATEWAY_ADMIN_KEY: 'admin-' + key,
  ANDROID_AUTO_CONFIRM: 'true', GMAIL_AUTO_CONFIRM: 'true',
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
    insert(path, data) {
      return this.transaction(path, current => current == null ? data : undefined);
    },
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
  source: 'android', gatewayReference: order.gatewayReference, eventId: 'device:event-1', reference: null, amountPaise: order.payablePaise,
  occurredAt: now, precisionMs: 1, ...overrides
});

test('QR uses exact payable paise, repeat creation is stable and two orders can share the same amount', async () => {
  const store = paymentStore(config, memoryDatabase());
  const [one, two, duplicate] = await Promise.all([
    store.create(orderInput('one')), store.create(orderInput('two')), store.create(orderInput('one'))
  ]);
  assert.equal(one.order.payablePaise, 55000);
  assert.equal(two.order.payablePaise, 55000);
  assert.notEqual(one.order.gatewayReference, two.order.gatewayReference);
  assert.equal(one.order.id, duplicate.order.id);
  assert.equal(Number(one.created) + Number(duplicate.created), 1);
  assert.equal(view(one.order, now).requestedAmount, '550.00');
  await assert.rejects(store.create({ ...orderInput('one'), amount: 55100 }), { status: 409 });
  assert.throws(() => amountPaise('550.001'), { status: 400 });
});

test('QR and exact amount expire together at five minutes', () => {
  const request = { amount: 55099, key: 'a', fingerprint: 'a', account: 'a', start: 29, now, id: 'a' };
  const { state } = reserve(null, request);
  const order = state.orders.a;
  assert.equal(order.payablePaise, 55099);
  assert.equal(view(order, now + 5 * 60_000 - 1).status, 'pending');
  assert.equal(view(order, now + 5 * 60_000).status, 'expired');
  assert.equal(reserve(state, { ...request, key: 'c', id: 'c', now }).state.orders.c.payablePaise, 55099);
  const next = reserve(state, { ...request, key: 'b', id: 'b', now: now + 5 * 60_000 });
  assert.equal(next.state.orders.b.payablePaise, 55099);
  assert.equal(next.state.orders.b.status, 'pending');
});

test('ninety concurrent orders get one amount and distinct GWP IDs and forty credits confirm the matching orders', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const orders = (await Promise.all(Array.from({ length: 90 }, (_, index) =>
    store.create(orderInput('concurrent-' + index))))).map(({ order }) => order);
  assert.equal(new Set(orders.map(order => order.gatewayReference)).size, 90);
  assert.ok(orders.every(order => order.payablePaise === 55000));
  const matches = await Promise.all(orders.slice(0, 40).map((order, index) =>
    store.observe(paidAlert(order, { eventId: 'credit-' + index }), now)));
  assert.deepEqual(matches.map(result => result.orderId), orders.slice(0, 40).map(order => order.id));
  assert.ok(matches.every(result => result.result === 'succeeded'));
  const saved = Object.values(await store.orders());
  assert.equal(saved.filter(order => order.status === 'succeeded').length, 40);
  assert.equal(saved.filter(order => order.status === 'pending').length, 50);
});

test('actual-format Paytm notification matches, incorrect package and non-credit texts are rejected', () => {
  const accepted = androidAlert(snapshot('550.30'), 'device');
  assert.equal(accepted.amountPaise, 55030);
  assert.equal(accepted.occurredAt, now);
  assert.equal(accepted.precisionMs, 1);
  assert.equal(accepted.postTimeOnly, false);
  assert.equal(androidAlert(snapshot('550.00'), 'device').amountPaise, 55000);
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

const paytmReceiptAt = Date.parse('2026-12-22T22:24:00+05:30');
const paytmSender = 'receipts@paytm.example';

function paytmReceipt({ subjectAmount = '1.07', bodyAmount = '1.07', id = 'mail-paytm-1', html = false, paytmId = 'MOB27ec35f3382253d',
  merchant = 'GARENA STORE', source = 'BHIM UPI 9918XX@mbk', receivedAt = paytmReceiptAt + 28_000 } = {}) {
  const lines = [
    'Paytm For Business #PaytmKaro', 'Payment Received', '₹ ' + bodyAmount, 'Rupee One only',
    'It will settle to your bank by 7 am tomorrow. Visit b.paytm.me for details.',
    'Transaction Count #4', 'From', source, 'In Account of', merchant,
    'Dec 22, 2026, 10:24 PM', 'Order ID: ' + paytmId,
    'Never Share your Card number, CVV, PIN, OTP, or Passcode.'
  ];
  const body = html ? '<html><body><table>' + lines.map(line =>
    '<tr><td>' + line.replace('₹', '&#8377;') + '</td></tr>').join('') + '</table></body></html>' : lines.join('\r\n');
  return { id, internalDate: String(receivedAt), payload: {
    mimeType: html ? 'text/html' : 'text/plain', body: { data: Buffer.from(body).toString('base64url') },
    headers: [{ name: 'From', value: paytmSender }, { name: 'Subject', value: 'Rs. ' + subjectAmount + ' paid at Dec 22, 2026, 10:24 PM' },
      { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=paytm.example' }]
  } };
}

test('Paytm plain-text and HTML receipts preserve paise, merchant and IST receipt minute', () => {
  const parse = message => gmailAlert(message, [paytmSender], 'garena store');
  for (const html of [false, true]) {
    const alert = parse(paytmReceipt({ html }));
    assert.equal(alert.amountPaise, 107);
    assert.equal(alert.occurredAt, paytmReceiptAt);
    assert.equal(alert.precisionMs, 28_001);
    assert.equal(alert.paytmReceiptId, 'mob27ec35f3382253d');
  }
  assert.equal(parse(paytmReceipt({ subjectAmount: '1.00', bodyAmount: '1' })).amountPaise, 100);
  assert.equal(parse(paytmReceipt({ bodyAmount: '1.00' })), null);
  assert.equal(parse(paytmReceipt({ merchant: 'OTHER STORE' })), null);
  assert.equal(parse(paytmReceipt({ source: 'Card' })), null);
  assert.equal(parse(paytmReceipt({ receivedAt: paytmReceiptAt - 1 })), null);
  const unauthenticated = paytmReceipt();
  unauthenticated.payload.headers[2].value = 'mx.google.com; dmarc=fail header.from=paytm.example';
  assert.equal(parse(unauthenticated), null);
});

test('Paytm receipts read each amount and order ID from the message', () => {
  const examples = [
    ['1', '1.00', 100, 'MOB123456789ABC'],
    ['100.00', '100', 10_000, 'GWP00000000000215'],
    ['1,000.00', '1,000', 100_000, 'GWP93281700147300'],
    ['400.5', '400.50', 40_050, 'shop-400-A8'],
    ['499.99', '499.99', 49_999, '4128b8d9e7124169a216b24d3458b5f0']
  ];
  for (const [subjectAmount, bodyAmount, expectedPaise, paytmId] of examples) {
    const message = paytmReceipt({ subjectAmount, bodyAmount, paytmId, html: true });
    const receipt = gmailAlert(message, [paytmSender], 'GARENA STORE');
    assert.equal(receipt.amountPaise, expectedPaise);
    assert.equal(receipt.paytmReceiptId, paytmId.toLowerCase());
  }
  for (const [subjectAmount, bodyAmount] of [['1,00.00', '100'], ['100.00', '10,,0'], ['499.00', '499.01']]) {
    assert.equal(gmailAlert(paytmReceipt({ subjectAmount, bodyAmount }), [paytmSender], 'GARENA STORE'), null);
  }
});

test('Paytm email confirms ₹1.07 directly and duplicate receipts cannot verify a second order', async () => {
  const db = memoryDatabase();
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, db);
  const orderId = 'first-107';
  const create = (id, at) => db.transaction('checkoutV2', state => reserve(state, {
    key: id, id, reference: id, amount: 107, start: 0, now: at, fingerprint: id, account: config.account
  }).state);
  const parse = message => gmailAlert(message, [paytmSender], 'GARENA STORE');
  await create(orderId, paytmReceiptAt + 12_000);
  const wrongAmount = parse(paytmReceipt({ paytmId: (await store.get(orderId)).gatewayReference, subjectAmount: '1.00', bodyAmount: '1', id: 'whole-rupee' }));
  assert.equal((await store.observe(wrongAmount, paytmReceiptAt + 30_000)).result, 'unmatched');
  assert.equal((await store.get(orderId)).status, 'pending');
  const valid = parse(paytmReceipt({ paytmId: (await store.get(orderId)).gatewayReference }));
  assert.equal((await store.observe(valid, paytmReceiptAt + 30_000)).result, 'succeeded');
  assert.equal((await store.get(orderId)).verification, 'gmail_notification');
  assert.deepEqual(Object.values(await store.outbox()).map(event => event.body.type), ['payment.succeeded']);
  await create('second-107', paytmReceiptAt + 32_000);
  assert.equal((await store.observe({ ...valid, eventId: 'duplicate-message', occurredAt: paytmReceiptAt + 33_000 },
    paytmReceiptAt + 50_000)).result, 'duplicate');
  assert.equal((await store.get('second-107')).status, 'pending');
});

test('Paytm email leaves two reservations in the same reported minute unresolved', async () => {
  const db = memoryDatabase();
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, db);
  for (const [id, offset] of [['prior', -285_000], ['current', 15_000]]) {
    await db.transaction('checkoutV2', state => reserve(state, {
      key: id, id, reference: id, amount: 107, start: 0, now: paytmReceiptAt + offset, fingerprint: id, account: config.account
    }).state);
  }
  const valid = gmailAlert(paytmReceipt(), [paytmSender], 'GARENA STORE');
  assert.equal((await store.observe(valid, paytmReceiptAt + 30_000)).reason, 'gateway_reference_required');
  assert.equal((await store.get('current')).status, 'pending');
  assert.deepEqual(await store.outbox(), {});
});

test('An exact Paytm Order ID resolves an overlapping minute even when email arrives after expiry', async () => {
  const db = memoryDatabase();
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, db);
  for (const [id, offset] of [['prior', -285_000], ['current', 15_000]]) {
    await db.transaction('checkoutV2', state => reserve(state, {
      key: id, id, reference: id, amount: 107, start: 0, now: paytmReceiptAt + offset, fingerprint: id,
      account: config.account, gatewayNumber: 100
    }).state);
  }
  const prior = await store.get('prior');
  const current = await store.get('current');
  assert.equal(prior.gatewayReference, 'GWP00000000000100');
  assert.equal(current.gatewayReference, 'GWP00000000000101');
  assert.equal((await store.getByGatewayReference(current.gatewayReference)).id, current.id);

  const parse = options => gmailAlert(paytmReceipt(options), [paytmSender], 'GARENA STORE');
  const observedAt = paytmReceiptAt + 30_000;
  const example = 'ddd2b27c2dd848e8b40b174c92b59f\n4c';
  assert.equal(parse({ paytmId: example }).paytmReceiptId, example.replace('\n', ''));
  assert.equal((await store.observe(parse({ paytmId: example }), observedAt)).result, 'unmatched');
  const wrongAmount = parse({ paytmId: current.gatewayReference, subjectAmount: '1.00', bodyAmount: '1', id: 'wrong-amount' });
  assert.equal((await store.observe(wrongAmount, observedAt)).result, 'unmatched');
  const lateArrival = paytmReceiptAt + 340_000;
  assert.equal(view(current, lateArrival).status, 'expired');
  const valid = parse({ paytmId: current.gatewayReference.toLowerCase(), id: 'correct-reference', receivedAt: lateArrival });
  assert.equal((await store.observe(valid, lateArrival)).result, 'succeeded');
  assert.equal((await store.observe({ ...valid, eventId: 'duplicate-ref' }, lateArrival)).result, 'duplicate');
  assert.equal((await store.get(prior.id)).status, 'pending');
  assert.equal((await store.get(current.id)).status, 'succeeded');
  assert.equal(Object.values(await store.outbox()).length, 1);
});

test('An email-confirmed payment cannot be credited again by a delayed Android alert after amount reuse', async () => {
  const db = memoryDatabase();
  const store = paymentStore({ ...config, autoConfirm: true, gmailAutoConfirm: true }, db);
  const reserveExact = (id, at, gatewayNumber) => db.transaction('checkoutV2', state => reserve(state, {
    key: id, id, reference: id, amount: 107, start: 0, now: at, fingerprint: id, account: config.account, gatewayNumber
  }).state);
  await reserveExact('first', paytmReceiptAt, 1);
  const first = await store.get('first');
  const email = gmailAlert(paytmReceipt({ paytmId: first.gatewayReference }), [paytmSender], 'GARENA STORE');
  assert.equal((await store.observe(email, paytmReceiptAt + 30_000)).result, 'succeeded');
  await reserveExact('too-soon', paytmReceiptAt + 60_000, 2);
  assert.equal((await store.get('too-soon')).payablePaise, first.payablePaise);
  await store.fail('too-soon', paytmReceiptAt + 61_000);
  await reserveExact('second', paytmReceiptAt + 300_000, 3);
  const second = await store.get('second');
  const postedAt = paytmReceiptAt + 310_000;
  const lateAndroid = paidAlert(second, { gatewayReference: null, occurredAt: postedAt, eventId: 'delayed-credit', postTimeOnly: true });
  assert.equal((await store.observe(lateAndroid, postedAt)).reason, 'gateway_reference_required');
  assert.equal((await store.get('second')).status, 'pending');
  assert.equal((await store.observe({ ...lateAndroid, eventId: 'new-credit', gatewayReference: second.gatewayReference }, postedAt)).result, 'succeeded');
  assert.deepEqual(Object.values(await store.outbox()).map(event => event.body.payment.id), ['first', 'second']);
});


test('Gmail API scan uses OAuth, records matching evidence and skips known message IDs', async () => {
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, memoryDatabase());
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
    const text = '₹' + view(order, now).payableAmount + ' credited. UTR: 123456789012. Order ' + order.gatewayReference;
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
    const other = (await store.create(orderInput('other-mail'))).order;
    assert.equal((await pollGmail(store, now, fetcher, undefined, other)).observed, 0);
    assert.equal((await store.get(order.id)).status, 'pending');
    const result = await pollGmail(store, now, fetcher, undefined, order);
    assert.equal(result.observed, 1);
    assert.equal((await store.get(order.id)).verification, 'gmail_notification');
    assert.equal((await pollGmail(store, now + 60_000, fetcher)).fetched, 0);
    assert.equal(reads, 2);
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
  assert.equal(first.result, 'unmatched');
  assert.equal(Object.keys(await store.outbox()).length, 0);

  const reference = '123456789012';
  const gmail = paidAlert(a, { source: 'gmail', eventId: 'mail-1', reference });
  assert.equal((await store.observe(gmail, now)).result, 'unmatched');
  assert.equal((await store.get(a.id)).observedReference, undefined);
  assert.equal((await store.confirm(a.id, reference, now)).verification, 'dashboard_verified');
  assert.equal((await store.observe({ ...gmail, gatewayReference: b.gatewayReference, amountPaise: b.payablePaise, eventId: 'mail-2' }, now)).result, 'conflict');
  assert.equal((await store.observe(paidAlert(b, { eventId: 'old', occurredAt: now - 300_000 }), now)).result, 'unmatched');
  await assert.rejects(store.confirm(b.id, reference, now), { status: 409 });
  assert.equal(Object.keys(await store.outbox()).length, 1);
});

test('a queued Android notification can verify an in-window payment without a UTR', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const order = (await store.create(orderInput('order', now))).order;
  const late = now + 7 * 60_000;
  const paidAt = now + 299_999;
  assert.equal(view(order, late).status, 'expired');
  const evidence = androidAlert(snapshot(view(order, late).payableAmount, {
    postedAt: paidAt, text: '₹' + view(order, late).payableAmount + ' Received from Test User\nOrder ' + order.gatewayReference
  }), 'device');
  assert.equal(evidence.reference, null);
  assert.ok(evidence.postTimeOnly);
  assert.equal((await store.observe({ ...evidence, eventId: 'after-window', occurredAt: now + 300_000 }, late)).result, 'unmatched');
  const first = await store.observe(evidence, late);
  assert.equal(first.result, 'succeeded');
  assert.equal((await store.get(order.id)).verification, 'android_notification');
  assert.deepEqual(await store.observe(evidence, late), first);
  assert.equal((await store.observe({ ...evidence, eventId: 'second-notification' }, late)).result, 'already_succeeded');
  assert.equal(Object.keys(await store.outbox()).length, 1);
});

test('Android still auto-confirms when Paytm reports a time rounded to the minute', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const order = (await store.create(orderInput('minute', now - 35_000))).order;
  const text = '₹' + view(order, now).payableAmount + ' Received from Test User\nReceived on 27 Aug 2026 06:38 PM';
  const evidence = androidAlert(snapshot('', { postedAt: now + 90_000, text: text + '\nOrder ' + order.gatewayReference }), 'device');
  assert.equal(evidence.precisionMs, 60_000);
  assert.equal((await store.observe(evidence, now + 90_000)).result, 'succeeded');
});

test('a reused amount requires a checkout reference and rejects another order UTR', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const differentKey = key => ({ ...orderInput(key, now), amount: 55099 });
  const original = (await store.create(differentKey('original'))).order;
  const release = now + 5 * 60_000;
  const reissue = (await store.create({ ...differentKey('replacement'), now: release })).order;
  assert.equal(original.payablePaise, reissue.payablePaise);
  const newCredit = paidAlert(reissue, { gatewayReference: null, occurredAt: release + 1000, eventId: 'new-event' });
  const delayed = paidAlert(original, { occurredAt: release - 1000, eventId: 'old-event', reference: '123456789012' });
  assert.equal((await store.observe(delayed, release + 1000)).orderId, original.id);
  assert.equal((await store.get(original.id)).status, 'succeeded');
  const copiedReference = { ...newCredit, gatewayReference: reissue.gatewayReference, eventId: 'copied-reference', reference: delayed.reference };
  assert.equal((await store.observe(copiedReference, release + 1000)).result, 'conflict');
  const oldQr = { ...newCredit, eventId: 'original-qr', orderId: original.id };
  assert.equal((await store.observe(oldQr, release + 1000)).result, 'unmatched');
  assert.equal((await store.observe(newCredit, release + 1000)).reason, 'gateway_reference_required');
  assert.equal((await store.observe({ ...newCredit, eventId: 'referenced-credit', gatewayReference: reissue.gatewayReference }, release + 1000)).result, 'succeeded');
  assert.equal((await store.get(reissue.id)).reviewReason, undefined);
  assert.equal(Object.keys(await store.outbox()).length, 2);
});

test('signed Android credits distinguish simultaneous equal amounts and emit one webhook per order', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const settings = { ...config, autoConfirm: true };
  const db = memoryDatabase();
  const store = paymentStore(settings, db);
  const delivered = [];
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings,
    sendEvent: (store, settings, id, at) => sendEvent(store, settings, id, at, async (_, options) => {
      delivered.push(JSON.parse(options.body));
      return { ok: true };
    })
  });
  const create = reference => request(handler, 'create', 'POST', {
    headers: { authorization: 'Bearer ' + key, 'idempotency-key': reference },
    body: { reference, amount: '599.99' }
  });
  const read = id => request(handler, 'status', 'GET', { id, headers: { authorization: 'Bearer ' + key } });
  const sendAlert = notification => {
    const deviceId = process.env.ANDROID_DEVICE_ID;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const data = JSON.stringify(notification);
    return request(handler, 'android', 'POST', {
      body: { deviceId, payload: data },
      headers: { 'x-observer-timestamp': timestamp, 'x-observer-signature':
        mac(process.env.ANDROID_OBSERVER_SECRET, deviceId + '.' + timestamp + '.' + data) }
    });
  };

  const first = (await create('first-order')).json;
  assert.equal(first.status, 'pending');
  assert.equal((await create('second-order')).status, 201);
  t.mock.timers.setTime(now + 5_000);
  const firstAlert = snapshot(first.payableAmount, { postedAt: Date.now(), title: 'Order ' + first.gatewayReference });
  assert.equal((await sendAlert(firstAlert)).json.result, 'succeeded');

  const second = (await create('second-order')).json;
  assert.notEqual(second.id, first.id);
  assert.equal(second.payableAmount, first.payableAmount);
  assert.equal(second.createdAt, now);
  await db.transaction('checkoutV2', state => {
    state.orders[second.id].amountReused = true;
    state.orders[second.id].reviewReason = 'reused_amount';
    return state;
  });
  assert.equal((await sendAlert(firstAlert)).json.orderId, first.id);
  assert.equal((await read(second.id)).json.status, 'pending');
  assert.equal(delivered.length, 1);

  t.mock.timers.setTime(now + 12_000);
  const secondAlert = snapshot(second.payableAmount, { id: 'b'.repeat(64), postedAt: Date.now() });
  assert.notEqual((await sendAlert(secondAlert)).json.result, 'succeeded');
  const referencedAlert = { ...secondAlert, id: 'c'.repeat(64), text: secondAlert.text + '\nOrder ' + second.gatewayReference };
  assert.equal((await sendAlert(referencedAlert)).json.result, 'succeeded');
  assert.equal((await read(second.id)).json.status, 'succeeded');
  assert.equal((await store.get(second.id)).reviewReason, undefined);
  assert.deepEqual(delivered.map(event => [event.type, event.payment.id]), [
    ['payment.succeeded', first.id], ['payment.succeeded', second.id]
  ]);
});

test('legacy Android detection can be rechecked without a UTR only with recorded match evidence', async () => {
  const db = memoryDatabase();
  const store = paymentStore({ ...config, autoConfirm: true }, db);
  const order = (await store.create(orderInput('legacy-order'))).order;
  await db.transaction('checkoutV2', state => {
    const legacy = state.orders[order.id];
    delete legacy.matchUntil;
    legacy.status = 'detected';
    legacy.verification = 'android_notification';
    return state;
  });
  await assert.rejects(store.recheckLegacyAndroid(order.id, now), { status: 409 });
  await db.transaction('checkoutV2', state => {
    state.alerts = { seen: { orderId: order.id, result: 'detected', at: now } };
    return state;
  });
  assert.equal((await store.recheckLegacyAndroid(order.id, now)).status, 'succeeded');
  assert.equal((await store.recheckLegacyAndroid(order.id, now)).status, 'succeeded');
  assert.equal(Object.keys(await store.outbox()).length, 1);
});

test('signed webhook is leased, retries keep same event ID and successful deliveries stop retrying', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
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
    assert.equal(JSON.parse(body).type, 'payment.succeeded');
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

test('a confirmed Gmail event is queued once per event ID and a failed delivery retries on the same job', async () => {
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('queue-webhook'));
  const { eventId } = await store.observe({
    source: 'gmail', eventId: 'queue-receipt', occurredAt: now + 1000,
    paytmReceiptId: order.gatewayReference.toLowerCase(), amountPaise: order.payablePaise
  }, now + 2000);
  assert.ok(eventId);
  const deliveries = [];
  await queueVerifiedEvents([eventId], async (topic, message, options) => {
    assert.equal(topic, 'payment-webhook-retries');
    assert.deepEqual(message, { id: eventId });
    assert.equal(options.idempotencyKey, eventId + '-0');
    deliveries.push(message);
  });
  assert.equal(deliveries.length, 1);
  const verifiedAt = now + 2000;
  const fetcher = async (_url, { headers, body }) => {
    assert.equal(headers['x-gateway-event-id'], eventId);
    assert.equal(JSON.parse(body).payment.id, order.id);
    deliveries.push(body);
    return new Response(null, { status: deliveries.length === 2 ? 503 : 204 });
  };
  await assert.rejects(sendQueuedEvent(store, config, eventId, verifiedAt, fetcher), { retryAfter: 60 });
  await assert.rejects(sendQueuedEvent(store, config, eventId, verifiedAt + 10_000, fetcher), { retryAfter: 50 });
  assert.equal(deliveries.length, 2);
  await sendQueuedEvent(store, config, eventId, verifiedAt + 60_000, fetcher);
  await sendQueuedEvent(store, config, eventId, verifiedAt + 70_000, fetcher);
  assert.equal(deliveries.length, 3);
  assert.equal((await store.outbox())[eventId].deliveredAt, verifiedAt + 60_000);
});

test('ShopGarena signs success separately and retries only to the dedicated website endpoint', async t => {
  const shopSecret = 'shop-webhook-' + key;
  process.env.SHOP_PAYMENT_WEBHOOK_SECRET = shopSecret;
  t.after(() => { delete process.env.SHOP_PAYMENT_WEBHOOK_SECRET; });
  const settings = { ...config, shopWebhook: {
    url: 'https://www.shopgarena.in/api/payment-webhook',
    origins: new Set(['https://www.shopgarena.in', 'https://shopgarena.in']),
  } };
  const store = paymentStore(settings, memoryDatabase());
  const reference = 'GS:ORDNUM20260827000000000001:dia-2:11111111';
  const siteId = 'a'.repeat(32);
  const otherId = 'b'.repeat(32);
  await store.createSite({ id: siteId, origin: 'https://shopgarena.in', active: true });
  await store.createSite({ id: otherId, origin: 'https://other.example.test', active: true });
  const scoped = { source: 'storefront', reference };
  const one = (await store.create({ ...orderInput('shop'), ...scoped, siteId })).order;
  const two = (await store.create({ ...orderInput('other'), ...scoped, siteId: otherId })).order;
  const three = (await store.create({ ...orderInput('legacy'), reference })).order;
  const four = (await store.create({ ...orderInput('shop-key'), source: 'garena-shop', reference })).order;
  for (const [index, order] of [one, two, three, four].entries()) {
    await store.confirm(order.id, String(123456789200 + index), now, order.payablePaise);
  }
  const outbox = await store.outbox();
  assert.equal(Object.values(outbox).some(e => e.body.payment.id === two.id), false);
  assert.equal(Object.keys(outbox).length, 3);
  const attempts = new Map();
  const fetcher = async (url, { headers, body }) => {
    const event = JSON.parse(body);
    const legacy = event.payment.id === three.id;
    assert.equal(url, legacy ? config.webhookUrl : settings.shopWebhook.url);
    assert.equal(headers['x-gateway-signature'], 'sha256=' + mac(
      legacy ? process.env.MERCHANT_WEBHOOK_SECRET : shopSecret, headers['x-gateway-timestamp'] + '.' + body));
    assert.equal(headers['x-gateway-event-id'], event.id);
    assert.equal(event.payment.verification, 'dashboard_verified');
    assert.equal('customer' in event.payment, false);
    const count = (attempts.get(event.id) ?? 0) + 1;
    attempts.set(event.id, count);
    return new Response(null, { status: event.payment.id === one.id && count === 1 ? 409 : 204 });
  };
  await retryEvents(store, settings, now, fetcher);
  // The worker adds elapsed milliseconds to its start time before delivery.
  const pending = Object.values(await store.outbox()).find(event=>event.body.payment.id===one.id);
  assert.equal(pending.attempts,1);
  assert.ok(pending.nextAt >= now + 60_000);
  await retryEvents(store, settings, pending.nextAt - 1, fetcher);
  assert.equal(attempts.get(pending.body.id),1);
  await retryEvents(store, settings, pending.nextAt, fetcher);
  assert.deepEqual([...attempts.values()].sort(), [1, 1, 2]);
});

function request(handler, action, method, { body, headers = {}, id, query = {} } = {}) {
  let status;
  const responseHeaders = {};
  return handler({ method, query: { action, id, ...query }, body, headers }, {
    setHeader(key, value) { responseHeaders[key] = value; },
    status(code) { status = code; return this; },
    json(json) { return { status, json, headers: responseHeaders }; }
  });
}

test('bot can page all storefronts and read a recent payment with a dedicated key', async t => {
  const botKey = 'read-only-' + key;
  process.env.GATEWAY_BOT_READ_KEY = botKey;
  t.after(() => { delete process.env.GATEWAY_BOT_READ_KEY; });
  t.mock.timers.enable({ apis: ['Date'], now });
  const db = memoryDatabase();
  const store = paymentStore(config, db);
  const { order: first } = await store.create({ ...orderInput('bot-first', now - 1), customer: { name: 'Private' } });
  const { order: second } = await store.create(orderInput('bot-second', now));
  store.botOrders = async args => {
    const orders = Object.values(await store.orders());
    if (args.lookup) return orders.filter(order => [order.gatewayReference, order.id].includes(args.lookup));
    return orders.filter(order => order.createdAt > args.createdAt).slice(0, args.limit + 1);
  };
  const handler = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => config });
  const authorize = secret => ({ authorization: 'Bearer ' + secret });
  const list = (query, headers = authorize(botKey)) => request(handler, 'bot-orders', 'GET', { query, headers });
  assert.equal((await list({}, authorize(key))).status, 401);
  assert.equal((await list({ limit: 101 })).status, 400);
  const { json: page } = await list({ limit: 1 });
  assert.equal(page.orders[0].id, first.id);
  assert.equal(page.orders[0].status, 'pending');
  assert.equal('customer' in page.orders[0], false);
  const { json: next } = await list({ limit: 1, cursor: page.nextCursor });
  assert.equal(next.orders[0].id, second.id);
  assert.equal(next.nextCursor, null);
  assert.equal((await store.confirm(first.id, '123456789012', now)).status, 'succeeded');
  assert.equal((await list({ id: first.gatewayReference })).json.status, 'succeeded');
  assert.equal((await request(handler, 'status', 'GET', { id: first.id, headers: authorize(botKey) })).status, 401);
});

test('registered websites isolate credentials and verify Paytm Order IDs on shared UPI checkout', async t => {
  const at = paytmReceiptAt + 10_000;
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const settings = { ...config, gmailAutoConfirm: true };
  const store = paymentStore(settings, memoryDatabase());
  const handler = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings });
  const browser = { origin: config.origin, host: new URL(config.origin).host };
  const login = await request(handler, 'dashboard-login', 'POST', { headers: browser, body: { key: 'admin-' + key } });
  const session = { ...browser, cookie: login.headers['set-cookie'].split(';')[0] };
  const post = (action, body, headers = session) => request(handler, action, 'POST', { body, headers });
  const registered = async (name, origin) => {
    const response = await post('dashboard-site-create', { name, origin });
    assert.equal(response.status, 201);
    return response.json;
  };
  const [one, two] = await Promise.all([registered('North Store', 'https://north.example'), registered('South Store', 'https://south.example')]);
  const headers = apiKey => ({ authorization: 'Bearer ' + apiKey, 'idempotency-key': 'same-attempt' });
  const make = (site, returnUrl) => post('create', { amount: '1.00', reference: 'same-reference', returnUrl }, headers(site.apiKey));
  assert.equal((await make(one, 'https://south.example/receipt')).status, 400);
  const [a, b] = await Promise.all([make(one, 'https://north.example/receipt'), make(two, 'https://south.example/receipt')]);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.json.id, b.json.id);
  assert.equal(a.json.payableAmount, b.json.payableAmount);
  assert.equal((await make(one, 'https://north.example/new-url')).status, 409);
  assert.equal((await make(one, 'https://north.example/receipt')).json.id, a.json.id);
  const verify = (order, apiKey) => post('verify', { id: order.gatewayReference, reference: order.reference,
    payableAmount: order.payableAmount, currency: 'INR' }, headers(apiKey));
  assert.equal((await verify(a.json, two.apiKey)).status, 404);
  assert.equal((await verify(a.json, key)).status, 404);
  assert.equal((await request(handler, 'status', 'GET', { id: b.json.id, headers: headers(one.apiKey) })).status, 404);
  const statusByReference = (order, apiKey) => request(handler, 'status', 'GET', { id: order.gatewayReference, headers: headers(apiKey) });
  assert.equal((await statusByReference(b.json, one.apiKey)).status, 404);
  assert.equal((await statusByReference(b.json, two.apiKey)).json.id, b.json.id);
  assert.equal((await post('fail', { id: a.json.gatewayReference, reference: a.json.reference }, headers(two.apiKey))).status, 404);
  const [id, token] = new URL(a.json.checkoutUrl).hash.slice(1).split('.');
  const checkout = (await post('checkout', { id, token }, {})).json;
  assert.equal(checkout.siteName, 'North Store');
  assert.equal(checkout.returnUrl, 'https://north.example/receipt');
  assert.equal(new URL(checkout.upiUri).searchParams.get('tr'), a.json.gatewayReference);
  assert.equal('customer' in checkout, false);

  for (const [order, site, suffix] of [[a.json, one, 'north'], [b.json, two, 'south']]) {
    const mail = paytmReceipt({ id: suffix, subjectAmount: order.payableAmount, bodyAmount: order.payableAmount,
      paytmId: order.gatewayReference, receivedAt: at + 1000 });
    const alert = gmailAlert(mail, [paytmSender], 'GARENA STORE');
    assert.equal((await store.observe(alert, at + 2000)).result, 'succeeded');
    const verified = await verify(order, site.apiKey);
    assert.equal(verified.json.verified, true);
    assert.equal(verified.json.verification, 'gmail_notification');
  }
  assert.deepEqual(await store.outbox(), {});
  const dash = await request(handler, 'dashboard-orders', 'GET', { headers: session });
  assert.equal(dash.json.sites.length, 2);
  assert.equal(dash.json.sites.some(site => 'apiKey' in site || 'keyHash' in site), false);
  assert.equal((await store.site(one.site.id)).keyHash.includes(one.apiKey), false);
  const rotated = await post('dashboard-site-update', { id: one.site.id, operation: 'rotate' });
  assert.equal((await verify(a.json, one.apiKey)).status, 401);
  assert.equal((await verify(a.json, rotated.json.apiKey)).json.verified, true);
  await post('dashboard-site-update', { id: one.site.id, operation: 'disable' });
  assert.equal((await verify(a.json, rotated.json.apiKey)).status, 401);
  assert.equal((await verify(b.json, two.apiKey)).json.verified, true);
});

test('an idempotent create retry restores Gmail recovery scheduling for the same live QR', async () => {
  const scheduled = [];
  const store = paymentStore(config, memoryDatabase());
  const handler = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => config,
    async scheduleBackups(order) { scheduled.push(order.id); } });
  const headers = { authorization: 'Bearer ' + key, 'idempotency-key': 'recover-mail-schedule' };
  const create = () => request(handler, 'create', 'POST', { headers, body: { reference: 'recover-mail', amount: '5.00' } });
  const first = await create();
  const replay = await create();
  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  assert.deepEqual(scheduled, [first.json.id, first.json.id]);
  await store.fail(first.json.id);
  assert.equal((await create()).json.status, 'failed');
  assert.equal(scheduled.length, 2);
});

test('dashboard configures isolated website hooks without per-site environment variables', async () => {
  const settings = { ...config, webhookUrl: null };
  const db = memoryDatabase();
  const store = paymentStore(settings, db);
  const handler = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings });
  const browser = { origin: config.origin, host: new URL(config.origin).host };
  const login = await request(handler, 'dashboard-login', 'POST', { headers: browser, body: { key: 'admin-' + key } });
  const headers = { ...browser, cookie: login.headers['set-cookie'].split(';')[0] };
  const post = (action, body) => request(handler, action, 'POST', { headers, body });
  const sites = [];
  const keys = ['A'.repeat(48), 'B'.repeat(48)];
  const received = [];
  const deliver = async (url, opts) => {
    received.push({ url, opts });
    return { ok: received.length !== 1 };
  };
  for (const i of [0, 1]) {
    const origin = 'https://shop' + i + '.example';
    const { site } = (await post('dashboard-site-create', { name: 'Store ' + i, origin })).json;
    sites.push(site);
    assert.equal(site.webhookUrl, origin + '/api/payment-webhook');
    const data = { id: site.id, operation: 'webhook' };
    assert.equal((await post('dashboard-site-update', data)).status, 400);
    const update = await post('dashboard-site-update', { ...data, signingSecret: keys[i] });
    assert.equal(update.json.site.webhookEnabled, true);
    assert.match(update.json.site.webhookRevision, /^[a-f0-9]{32}$/);
    const read = () => request(handler, 'dashboard-site-read', 'GET', { headers, id: site.id });
    assert.equal((await request(handler, 'dashboard-site-read', 'GET', { id: site.id })).status, 401);
    assert.deepEqual((await read()).json.site, update.json.site);
    assert.equal('hook' in update.json.site, false);
    assert.equal((await post('dashboard-site-update', { ...data, revision: ['a'.repeat(32)] })).status, 400);
    const original = store.site;
    store.site = async id => ({ ...await original(id), hook: { enabled: true, sealed: 'broken' } });
    assert.equal((await read()).status, 409);
    assert.equal((await post('dashboard-site-update', data)).status, 409);
    store.site = original;
    assert.equal(JSON.stringify(update.json).includes(keys[i]), false);
    assert.equal(JSON.stringify(await store.site(site.id)).includes(keys[i]), false);
    const { order } = await store.create({ ...orderInput('order' + i), source: 'storefront', siteId: site.id });
    await store.confirm(order.id, '12345678901' + i, now);
    await sendEvent(store, settings, digest(order.id + ':payment.succeeded'), now, deliver);
  }
  await retryEvents(store, settings, now + 60000, deliver);
  assert.deepEqual(received.map(item => item.url), [sites[0].webhookUrl, sites[1].webhookUrl, sites[0].webhookUrl]);
  for (const [index, { opts }] of received.entries()) {
    assert.equal(JSON.parse(opts.body).siteId, sites[index % 2].id);
    const time = opts.headers['x-gateway-timestamp'];
    assert.equal(opts.headers['x-gateway-signature'], 'sha256=' + mac(keys[index % 2], time + '.' + opts.body));
    assert.equal(opts.redirect, 'error');
  }
  const id = sites[0].id;
  const { order } = await store.create({ ...orderInput('paused'), source: 'storefront', siteId: id });
  await store.confirm(order.id, '123456789015', now);
  await post('dashboard-site-update', { id, operation: 'webhook-off' });
  await retryEvents(store, { ...settings, webhookUrl: config.webhookUrl }, now + 65000, deliver);
  assert.equal(received.length, 3);
  assert.equal((await post('dashboard-site-update', { id, operation: 'webhook' })).json.site.webhookEnabled, true);
  await retryEvents(store, settings, now + 130000, deliver);
  assert.equal(received.length, 4);
  assert.equal(received[3].url, sites[0].webhookUrl);
});

test('Vercel switches independently stop Android processing and Gmail push or scheduled scans', async t => {
  const names = ['ANDROID_AUTO_CONFIRM', 'GMAIL_AUTO_CONFIRM', 'GMAIL_PUBSUB_TOPIC'];
  const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.ANDROID_AUTO_CONFIRM = 'false';
  process.env.GMAIL_PUBSUB_TOPIC = 'projects/test/topics/gmail';
  let scans = 0;
  let watches = 0;
  let maintained = 0;
  const handler = gateway({
    dbConfigured: () => true,
    readSettings: () => config,
    paymentStore: () => ({ async maintain() { maintained++; } }),
    requireGmailPush: async () => {},
    pollGmail: async () => { scans++; return { enabled: true }; },
    watchGmail: async () => { watches++; return { enabled: true }; },
    retryEvents: async () => {}
  });
  const push = action => request(handler, action, 'POST', { body: {} });
  const cron = () => request(handler, 'cron', 'GET', { headers: { authorization: 'Bearer cron-' + key } });
  assert.deepEqual((await push('android')).json, { result: 'ignored', reason: 'android_disabled' });
  assert.deepEqual((await push('gmail-push')).json, { received: true });
  assert.equal((await cron()).json.gmailWatch.enabled, true);
  assert.deepEqual([scans, watches, maintained], [2, 1, 1]);

  process.env.ANDROID_AUTO_CONFIRM = 'true';
  process.env.GMAIL_AUTO_CONFIRM = 'false';
  assert.equal((await push('android')).status, 401);
  assert.deepEqual((await push('gmail-push')).json, { received: true, reason: 'gmail_disabled' });
  const disabledCron = await cron();
  assert.equal(disabledCron.json.gmail.enabled, false);
  assert.equal(disabledCron.json.gmailWatch.enabled, false);
  assert.deepEqual([scans, watches, maintained], [2, 1, 2]);
});

test('Concurrent Android and Gmail confirmation produces one successful order and one event', async () => {
  const store = paymentStore({ ...config, autoConfirm: true, gmailAutoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('both-channels'));
  const android = paidAlert(order, { occurredAt: now - 1000 });
  const gmail = { ...android, source: 'gmail', eventId: 'same-transfer-email', paytmReceiptId: order.gatewayReference.toLowerCase() };
  const results = await Promise.all([store.observe(android, now), store.observe(gmail, now)]);
  assert.equal(results.filter(result => result.result === 'succeeded').length, 1);
  assert.equal((await store.get(order.id)).status, 'succeeded');
  assert.deepEqual(Object.keys(await store.outbox()), [digest(order.id + ':payment.succeeded')]);
});

test('authenticated Gmail push confirms an exact referenced credit and the merchant verifies it once', async t => {
  const settings = { ...config, gmailAutoConfirm: true };
  const store = paymentStore(settings, memoryDatabase());
  const { order } = await store.create(orderInput('gmail-push', Date.now() - 60_000));
  const sender = 'credit@payments.example';
  const mailbox = 'merchant@example.test';
  const audience = config.origin + '/api/gateway?action=gmail-push';
  const serviceAccount = 'push@cloud.example.test';
  const subscription = 'projects/test/subscriptions/gmail';
  const topic = 'projects/test/topics/gmail';
  const env = {
    GMAIL_CLIENT_ID: 'test-id', GMAIL_CLIENT_SECRET: 'test-secret', GMAIL_REFRESH_TOKEN: 'test-refresh',
    GMAIL_ALERT_SENDERS: sender, GMAIL_MAILBOX: mailbox, GMAIL_PUBSUB_AUDIENCE: audience,
    GMAIL_PUBSUB_SERVICE_ACCOUNT: serviceAccount, GMAIL_PUBSUB_SUBSCRIPTION: subscription,
    GMAIL_PUBSUB_TOPIC: topic, GMAIL_ALERT_LABEL_ID: 'Label_42', GARENA_SHOP_API_KEY: 'shop-' + key
  };
  const originals = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const now = Date.now();
  const payableAmount = view(order, now).payableAmount;
  const text = 'INR ' + payableAmount + ' credited. UTR: 432143214321. Order ' + order.gatewayReference;
  const mail = {
    id: 'credit1', internalDate: String(now), payload: {
      mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') },
      headers: [{ name: 'From', value: sender },
        { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=payments.example' }]
    }
  };
  const wrap = data => ({ ok: true, json: async () => data });
  const fetcher = async (target, options) => {
    const url = new URL(target);
    if (url.origin === 'https://oauth2.googleapis.com') return wrap({ access_token: 'test-access' });
    if (url.pathname.endsWith('/watch')) {
      assert.deepEqual(JSON.parse(options.body), { topicName: topic, labelIds: ['Label_42'], labelFilterBehavior: 'include' });
      return wrap({ expiration: '1900000000000' });
    }
    if (url.pathname.endsWith('/messages')) return wrap({ messages: [{ id: mail.id }] });
    assert.match(url.pathname, /\/credit1$/);
    return wrap(mail);
  };
  const verifier = { async verifyIdToken(options) {
    assert.equal(options.audience, audience);
    if (options.idToken !== 'google-token') throw Error('Invalid token');
    return { getPayload: () => ({ email: serviceAccount, email_verified: true }) };
  } };
  const sent = [];
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings,
    requireGmailPush: (req, data) => requireGmailPush(req, data, verifier),
    pollGmail: (store, now, _, onVerified) => pollGmail(store, now, fetcher, onVerified),
    sendEvent: (store, settings, id, now) => sendEvent(store, settings, id, now, async (_url, { body }) => {
      sent.push(JSON.parse(body));
      return { ok: true };
    })
  });
  const body = { subscription, message: { data: Buffer.from(JSON.stringify({ emailAddress: mailbox, historyId: '42' })).toString('base64') } };
  const post = (action, body, key) => request(handler, action, 'POST', { body, headers: { authorization: 'Bearer ' + key } });
  const expected = { id: order.id, reference: order.reference, payableAmount, currency: 'INR' };
  assert.equal((await post('verify', expected, key)).json.verified, false);
  assert.equal((await post('gmail-push', body, 'wrong')).status, 401);
  assert.equal((await post('gmail-push', { ...body, subscription: 'other' }, 'google-token')).status, 400);
  assert.equal((await post('gmail-push', body, 'google-token')).status, 200);
  assert.equal((await post('gmail-push', body, 'google-token')).status, 200);
  const verified = await post('verify', expected, key);
  assert.equal(verified.json.verified, true);
  assert.equal(verified.json.verification, 'gmail_notification');
  assert.equal((await post('verify', { ...expected, id: order.gatewayReference }, key)).json.id, order.id);
  assert.equal((await post('verify', { ...expected, id: order.gatewayReference }, 'shop-' + key)).status, 404);
  assert.equal((await post('verify', { ...expected, payableAmount: '1.00' }, key)).status, 409);
  assert.equal((await post('verify', expected, 'shop-' + key)).status, 404);
  assert.equal((await store.get(order.id)).confirmedReference, '432143214321');
  assert.deepEqual(sent.map(e => e.type), ['payment.succeeded']);
  assert.deepEqual(await watchGmail(fetcher), { enabled: true, expiresAt: 1900000000000 });
});

test('an email without a checkout reference cannot automatically confirm a payment', async () => {
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('gmail-review'));
  const evidence = paidAlert(order, { source: 'gmail', reference: '123412341234', gatewayReference: null });
  assert.equal((await store.observe(evidence, now)).result, 'unmatched');
  assert.equal((await store.get(order.id)).status, 'pending');
  assert.deepEqual(await store.outbox(), {});
});

test('storefront creates QR, polls, opens checkout and receives signed Android observation', async () => {
  const settings = { ...config, autoConfirm: true };
  const store = paymentStore(settings, memoryDatabase());
  const sent = [];
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings,
    sendEvent: async (_s, _c, eventId) => sent.push(eventId)
  });
  const headers = { authorization: 'Bearer ' + key, 'idempotency-key': 'merchant-55' };
  const create = await request(handler, 'create', 'POST', {
    headers, body: { reference: 'A-550', amount: '550.00' }
  });
  assert.equal(create.status, 201);
  const { id, upiUri, qr, payableAmount, checkoutUrl } = create.json;
  assert.match(create.json.gatewayReference, /^GWP\d{14}$/);
  assert.equal(payableAmount, '550.00');
  assert.equal(new URL(upiUri).searchParams.get('tr'), create.json.gatewayReference);
  assert.equal(new URL(upiUri).searchParams.get('tn'), 'Order ' + create.json.gatewayReference);
  assert.match(qr, /^data:image\/png;base64,/);
  assert.equal(new URL(upiUri).searchParams.get('am'), payableAmount);
  assert.equal(new URL(upiUri).searchParams.get('pa'), config.vpa);
  const [, checkoutToken] = new URL(checkoutUrl).hash.slice(1).split('.');
  assert.equal((await request(handler, 'checkout', 'POST', { body: { id, token: 'invalid' } })).status, 401);
  assert.equal((await request(handler, 'checkout', 'POST', { body: { id, token: checkoutToken } })).json.status, 'pending');

  const timestamp = String(Math.floor(Date.now() / 1000));
  const input = JSON.stringify(snapshot(payableAmount, {
    postedAt: Date.now(), text: '₹' + payableAmount + ' Received from Test User\nOrder ' + create.json.gatewayReference
  }));
  const deviceId = 'android-test';
  const body = { deviceId, payload: input };
  const auth = {
    'x-observer-timestamp': timestamp,
    'x-observer-signature': mac(process.env.ANDROID_OBSERVER_SECRET, deviceId + '.' + timestamp + '.' + input)
  };
  assert.equal((await request(handler, 'android', 'POST', { body })).status, 401);
  const result = await request(handler, 'android', 'POST', { body, headers: auth });
  assert.equal(result.json.result, 'succeeded');
  assert.equal(sent[0], digest(id + ':payment.succeeded'));
  assert.equal((await request(handler, 'status', 'GET', { headers, id })).json.status, 'succeeded');
});

test('storefront can close an unpaid QR before replacing it', async () => {
  const store = paymentStore(config, memoryDatabase());
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => config, sendEvent: async () => {}
  });
  const headers = { authorization: 'Bearer ' + key, 'idempotency-key': 'merchant-close-qr' };
  const created = await request(handler, 'create', 'POST', {
    headers, body: { reference: 'CLOSE-QR', amount: '550.00' }
  });
  const id = created.json.id;
  assert.equal((await request(handler, 'fail', 'POST', { body: { id } })).status, 401);
  const closed = await request(handler, 'fail', 'POST', { headers, body: { id: created.json.gatewayReference } });
  assert.equal(closed.status, 200);
  assert.equal(closed.json.status, 'failed');
  assert.equal(closed.json.qr, undefined);
  assert.equal((await request(handler, 'fail', 'POST', { headers, body: { id } })).json.status, 'failed');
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
  const buyer = { name: 'Dashboard buyer', mobile: '+919876543210', email: 'buyer@example.com' };
  const created = await request(handler, 'dashboard-create', 'POST', {
    headers: { ...session, 'idempotency-key': 'new-dashboard-order' },
    body: { amount: '550.00', reference: 'TEST-1', customer: buyer }
  });
  assert.equal(created.status, 201);
  assert.match(created.json.qr, /^data:image\/png;base64,/);
  const id = created.json.id;
  const list = await request(handler, 'dashboard-orders', 'GET', { headers: session });
  assert.equal(list.json.orders[0].source, 'dashboard');
  assert.deepEqual(list.json.orders[0].customer, buyer);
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

test('maintenance retains orders, lookup keys and evidence even after expiry', async () => {
  const db = memoryDatabase();
  const store = paymentStore(config, db);
  const oldTime = now - 12 * 86_400_000;
  const expired = (await store.create(orderInput('expired', oldTime))).order;
  const failed = (await store.create(orderInput('failed', oldTime))).order;
  const succeeded = (await store.create(orderInput('succeeded', oldTime))).order;
  const detected = (await store.create(orderInput('detected', oldTime))).order;
  const pending = (await store.create(orderInput('pending', now))).order;
  await store.fail(failed.id, oldTime + 180_000);
  await store.confirm(succeeded.id, '222222222222', oldTime + 180_000);
  await db.transaction('checkoutV2/orders/' + detected.id, order => ({ ...order, status: 'detected', verification: 'android_notification' }));
  const late = now + 90 * 86_400_000;
  for (const [id, event] of Object.entries(await store.outbox())) {
    await store.event(id, () => ({ ...event, deliveredAt: oldTime + 180_000 }));
  }
  await store.maintain(now);
  assert.equal(view(await store.get(expired.id), now).status, 'expired');
  assert.equal((await store.get(failed.id)).status, 'failed');
  assert.equal((await store.get(pending.id)).status, 'pending');
  await store.maintain(late);
  for (const order of [expired, failed, succeeded, detected, pending]) {
    assert.equal((await store.getByGatewayReference(order.gatewayReference)).id, order.id);
  }
  assert.equal((await store.create(orderInput('expired', late))).order.id, expired.id);
  assert.ok(Object.keys(await store.outbox()).length > 0);
  assert.equal((await store.get(succeeded.id)).status, 'succeeded');
  assert.equal((await store.get(detected.id)).status, 'detected');
  assert.equal(view(await store.get(detected.id), late).status, 'expired');
});

test('checkout hides the QR at five minutes and confirms a delayed signed alert from within the window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const settings = { ...config, autoConfirm: true };
  const store = paymentStore(settings, memoryDatabase());
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings, sendEvent: async () => {}
  });
  const created = await request(handler, 'create', 'POST', {
    headers: { authorization: 'Bearer ' + key, 'idempotency-key': 'qr-expiry' },
    body: { reference: 'LATE-QR', amount: '550.00' }
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.expiresAt - created.json.createdAt, 300_000);
  assert.equal(created.json.matchUntil - created.json.createdAt, 300_000);
  const [id, token] = new URL(created.json.checkoutUrl).hash.slice(1).split('.');
  t.mock.timers.setTime(now + 300_000);
  const open = () => request(handler, 'checkout', 'POST', { body: { id, token } });
  const expired = await open();
  assert.equal(expired.json.status, 'expired');
  assert.equal(expired.json.qr, undefined);
  assert.equal(expired.json.upiUri, undefined);

  const deviceId = 'android-test';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const input = JSON.stringify(snapshot('', {
    postedAt: now + 299_999, text: '₹' + created.json.payableAmount + ' Received from Test User\nOrder ' + created.json.gatewayReference
  }));
  const matched = await request(handler, 'android', 'POST', {
    body: { deviceId, payload: input },
    headers: { 'x-observer-timestamp': timestamp, 'x-observer-signature':
      mac(process.env.ANDROID_OBSERVER_SECRET, deviceId + '.' + timestamp + '.' + input) }
  });
  assert.equal(matched.json.result, 'succeeded');
  assert.equal((await open()).json.status, 'succeeded');
});

test('a rounded payment time straddling QR expiry stays in review', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('expiry-boundary', now));
  const alert = paidAlert(order, { occurredAt: order.expiresAt - 10_000, precisionMs: 60_000 });
  const result = await store.observe(alert, order.expiresAt + 65_000);
  assert.equal(result.result, 'ambiguous');
  assert.equal((await store.get(order.id)).reviewReason, 'reservation_boundary');
  assert.equal(view(await store.get(order.id), order.expiresAt + 65_000).status, 'expired');
});

test('exact amount range and repeated GWP collisions with more than 99 orders', () => {
  assert.equal(amountPaise('1'), 100);
  assert.equal(amountPaise('100000.00'), 10000000);
  assert.throws(() => amountPaise('100000.01'), { status: 400 });
  assert.throws(() => amountPaise('0.99'), { status: 400 });
  let state;
  for (let i = 0; i < 101; i++) {
    ({ state } = reserve(state, {
      amount: 55000, key: 'capacity-' + i, fingerprint: 'capacity-' + i, id: 'order-' + i, now, gatewayNumber: 42, account: 'a'
    }));
  }
  const orders = Object.values(state.orders);
  assert.equal(new Set(orders.map(order => order.gatewayReference)).size, 101);
  assert.ok(orders.every(order => order.payablePaise === 55000));
});

test('customer data stays private and is preserved from pending through successful payment', async () => {
  const settings = { ...config, autoConfirm: true };
  const store = paymentStore(settings, memoryDatabase());
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings, sendEvent: async () => {}
  });
  const headers = { authorization: 'Bearer ' + key, 'idempotency-key': 'customer-interaction' };
  const sendCreate = customer => request(handler, 'create', 'POST', {
    headers, body: { reference: 'ORDER-PII', amount: '550.00', customer }
  });
  assert.equal((await sendCreate({ name: 'Asha' })).status, 400);
  assert.equal((await sendCreate({ name: 'Asha', mobile: '123', email: 'asha@example.com' })).status, 400);
  assert.equal((await sendCreate({ name: 'Asha', mobile: '9876543210', email: 'asha' })).status, 400);

  const raw = { name: '  आशा   शर्मा ', mobile: '9876543210', email: 'Asha@EXAMPLE.COM', extra: 'ignore' };
  const normalized = { name: 'आशा शर्मा', mobile: '+919876543210', email: 'Asha@example.com' };
  const made = await sendCreate(raw);
  assert.equal(made.status, 201);
  assert.deepEqual(made.json.customer, normalized);
  const id = made.json.id;
  assert.deepEqual((await store.get(id)).customer, normalized);
  assert.equal((await sendCreate(normalized)).json.id, id);
  assert.equal((await sendCreate({ ...normalized, email: 'changed@example.com' })).status, 409);
  assert.equal((await request(handler, 'status', 'GET', { id })).status, 401);

  const [, token] = new URL(made.json.checkoutUrl).hash.slice(1).split('.');
  const checkout = () => request(handler, 'checkout', 'POST', { body: { id, token } });
  assert.equal('customer' in (await checkout()).json, false);
  assert.ok(!made.json.upiUri.includes(normalized.mobile));
  const stored = await store.get(id);
  const paidAt = Date.now();
  const { eventId } = await store.observe(paidAlert(stored, { occurredAt: paidAt }), paidAt);
  const paid = await request(handler, 'status', 'GET', { headers, id });
  assert.equal(paid.json.status, 'succeeded');
  assert.equal(paid.json.succeededAt, paidAt);
  assert.deepEqual(paid.json.customer, normalized);
  assert.equal('customer' in (await checkout()).json, false);
  assert.equal('customer' in (await store.outbox())[eventId].body.payment, false);
  assert.deepEqual((await store.get(id)).customer, normalized);
});

test('a rounded timestamp which may start before reservation needs review', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('start-boundary', now));
  const result = await store.observe(paidAlert(order, {
    occurredAt: order.createdAt - 10_000, precisionMs: 60_000
  }), now + 65_000);
  assert.equal(result.result, 'ambiguous');
  assert.equal((await store.get(order.id)).status, 'pending');
  assert.equal((await store.get(order.id)).reviewReason, 'reservation_boundary');
});

test('a signed notification posted inside the first reserved minute uses its precise post time', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('refined-boundary', now - 10_000));
  const alert = androidAlert(snapshot(view(order, now).payableAmount, { title: 'Order ' + order.gatewayReference }), 'device');
  assert.equal(alert.occurredAt, now);
  assert.equal((await store.observe(alert, now)).result, 'succeeded');
  assert.equal((await store.get(order.id)).reviewReason, undefined);
});

const ist = clock => Date.parse('2026-12-12T' + clock + '+05:30');
function lockedNotification(overrides = {}) {
  return snapshot('', {
    title: '₹599.54 Example से प्राप्त हुआ', text: 'Received on 12 Dec 2026, 01:46:30 PM',
    postedAt: ist('13:51:09'), ...overrides
  });
}

test('Paytm Business mixed language, seconds, Hindi minute and IST noon/midnight', () => {
  for (const [text, time, precision] of [
    ['Received on 12 Dec 2026, 03:10:30 PM', '15:10:30', 1000],
    ['Received on 12 Dec 2026, 12:01:04 AM', '00:01:04', 1000],
    ['Received on 12 Dec 2026 12:01:04 PM', '12:01:04', 1000],
    ['12 Dec 2026 03:10 PM को प्राप्त हुआ', '15:10:00', 60000],
    ['12 Dec 2026 03:10 PM को प्राप्त हुआ\nReceived on 12 Dec 2026, 03:10:30 PM', '15:10:30', 1000]
  ]) {
    const alert = androidAlert(lockedNotification({ text, postedAt: ist('15:16:00') }), 'device');
    assert.equal(alert.amountPaise, 59954);
    assert.equal(alert.occurredAt, ist(time));
    assert.equal(alert.precisionMs, precision);
    assert.equal(alert.postTimeOnly, false);
  }
});

test('reject invalid and conflicting payment times, refunds, untrusted packages and accept whole rupees', () => {
  for (const text of [
    'Received on 31 Feb 2026, 01:46:30 PM', 'Received on 12 Dec 2026, 01:46:65 PM',
    'Received on 12 Dec 2026, 13:46:30 PM', 'Received on 12 Dec 2026, 01:46:30 PM\nReceived on 12 Dec 2026, 01:47:30 PM',
    'रिफंड 12 Dec 2026 01:46 PM को प्राप्त हुआ', 'भुगतान अनुरोध प्राप्त हुआ',
    '₹599.65 Received on 12 Dec 2026, 01:46:30 PM'
  ]) assert.equal(androidAlert(lockedNotification({ text }), 'phone'), null);
  assert.equal(androidAlert(lockedNotification({ packageName: 'test' }), 'phone'), null);
  assert.equal(androidAlert(lockedNotification({ title: '₹1.00 Example से प्राप्त हुआ' }), 'phone').amountPaise, 100);
});

test('signed locked-phone receipt matches expired original QR, not the reused amount, and sends one webhook', async t => {
  const now = ist('13:51:10');
  t.mock.timers.enable({ apis: ['Date'], now });
  const db = memoryDatabase();
  const settings = { ...config, autoConfirm: true };
  const store = paymentStore(settings, db);
  for (const [id, start] of [['original', '13:44:15'], ['replacement', '13:50:00']]) {
    await db.transaction('checkoutV2', state => reserve(state, {
      account: settings.account, key: id, reference: id, id, amount: 59954,
      fingerprint: id, start: 53, now: ist(start)
    }).state);
  }
  assert.equal(view(await store.get('original'), now).status, 'expired');
  const dispatched = [];
  const handler = gateway({
    paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings,
    sendEvent: (store, cfg, eventId, at) => sendEvent(store, cfg, eventId, at, async (_, options) => {
      dispatched.push(JSON.parse(options.body));
      return { ok: true };
    })
  });
  const send = notification => {
    const deviceId = process.env.ANDROID_DEVICE_ID;
    const timestamp = String(now / 1000);
    const payload = JSON.stringify(notification);
    return request(handler, 'android', 'POST', {
      body: { deviceId, payload },
      headers: { 'x-observer-timestamp': timestamp, 'x-observer-signature':
        mac(process.env.ANDROID_OBSERVER_SECRET, deviceId + '.' + timestamp + '.' + payload) }
    });
  };
  const ref = (await store.get('original')).gatewayReference;
  const receipt = opts => {
    const note = lockedNotification(opts);
    return { ...note, text: note.text + '\nOrder ' + ref };
  };
  assert.equal((await send(receipt())).json.result, 'succeeded');
  assert.equal((await send(receipt())).json.orderId, 'original');
  const copy = receipt({ id: 'b'.repeat(64), text: '12 Dec 2026 01:46 PM को प्राप्त हुआ' });
  assert.equal((await send(copy)).json.result, 'already_succeeded');
  assert.equal((await store.get('replacement')).status, 'pending');
  assert.deepEqual(dispatched.map(event => [event.type, event.payment.id]), [['payment.succeeded', 'original']]);
  const unmatched = await send(receipt({ id: 'c'.repeat(64), title: '₹599.55 Example से प्राप्त हुआ' }));
  assert.equal(unmatched.json.reason, 'no_matching_reservation');
  const ignored = await send(receipt({ id: 'd'.repeat(64), title: '₹1.00 Example से प्राप्त हुआ' }));
  assert.equal(ignored.json.reason, 'no_matching_reservation');
  assert.equal((await request(handler, 'dashboard-alerts', 'GET')).status, 401);
  const browser = { host: 'gateway.example.test', origin: 'https://gateway.example.test' };
  const login = await request(handler, 'dashboard-login', 'POST', { headers: browser, body: { key: 'admin-' + key } });
  const headers = { cookie: login.headers['set-cookie'].split(';')[0] };
  const rows = (await request(handler, 'dashboard-alerts', 'GET', { headers })).json.alerts;
  assert.equal(rows.length, 4);
  assert.doesNotMatch(JSON.stringify(await store.alerts()), /Example|Received on|प्राप्त/);
  const row = rows.find(item => item.amount === '599.55');
  assert.equal(row.amount, '599.55');
  assert.equal(row.paymentAt, ist('13:46:30'));
  assert.equal(row.postedAt, ist('13:51:09'));
  assert.equal(row.at, now);
});

test('Hindi notification without GWP cannot confirm either overlapping QR', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  for (const start of ['13:41:15', '13:46:15']) {
    await store.create({ ...orderInput(start, ist(start)), amount: 59999 });
  }
  const alert = androidAlert(lockedNotification({
    title: '₹599.99 Test से प्राप्त हुआ', text: '12 Dec 2026 01:46 PM को प्राप्त हुआ', postedAt: ist('13:46:37')
  }), 'test');
  assert.equal((await store.observe(alert, ist('13:51:10'))).reason, 'gateway_reference_required');
  assert.deepEqual(await store.outbox(), {});
});

test('Garena Shop uses separate credentials, IDs and polling, with no cross-store webhook', async () => {
  const store = paymentStore(config, memoryDatabase());
  const handler = gateway({paymentStore: () => store, dbConfigured: () => true, readSettings: () => config});
  const a = {authorization: 'Bearer ' + key, 'idempotency-key': 'reused'};
  const b = {authorization: 'Bearer shop-' + key, 'idempotency-key': 'reused'};
  const body = {reference: 'GS-order-11', amount: '999.00'};
  const create = headers => request(handler, 'create', 'POST', {headers, body});
  const status = (headers,id) => request(handler, 'status', 'GET', {headers,id});
  const fail = (headers,id,reference) => request(handler, 'fail', 'POST', {headers,body:{id,reference}});
  const original = await create(a);
  assert.equal(original.status, 201);
  assert.equal((await create(b)).status,401);
  process.env.GARENA_SHOP_API_KEY = 'shop-' + key;
  try {
    const shop = await create(b);
    assert.equal(shop.status,201);
    assert.notEqual(shop.json.id,original.json.id);
    assert.equal(shop.json.payableAmount,original.json.payableAmount);
    assert.equal((await create(b)).json.id,shop.json.id);
    assert.equal((await status(b,original.json.id)).status,404);
    assert.equal((await status(a,shop.json.id)).status,404);
    assert.equal((await fail(b,original.json.id,body.reference)).status,404);
    assert.equal((await fail(a,shop.json.id,body.reference)).status,404);
    assert.equal((await fail(b,shop.json.id,'wrong-ref')).status,409);
    assert.equal((await status(b,shop.json.id)).json.status,'pending');
    assert.equal((await status(a,original.json.id)).json.status,'pending');
    await store.confirm(shop.json.id,'123456789101',Date.now());
    assert.equal((await status(b,shop.json.id)).json.status,'succeeded');
    assert.equal((await fail(b,shop.json.id,body.reference)).status,409);
    assert.deepEqual(Object.keys(await store.outbox() ?? {}),[]);
    await store.confirm(original.json.id,'123456789102',Date.now());
    assert.equal(Object.keys(await store.outbox()).length,1);
  } finally {
    delete process.env.GARENA_SHOP_API_KEY;
  }
});


test('cancel releases a referenced QR immediately without crediting a new order from an old alert', async () => {
  const db = memoryDatabase();
  const store = paymentStore({ ...config, autoConfirm: true, gmailAutoConfirm: true }, db);
  const allocate = (id, at, gatewayNumber) => db.transaction('checkoutV2', state => reserve(state, {
    key: id, id, reference: id, amount: 55099, start: 0, now: at, fingerprint: id,
    account: config.account, gatewayNumber
  }).state);
  await allocate('old', now - 1000, 1);
  const old = await store.get('old');
  await store.fail('old', now);
  await allocate('new', now + 1, 2);
  const current = await store.get('new');
  assert.equal(current.payablePaise, old.payablePaise);
  assert.notEqual(current.gatewayReference, old.gatewayReference);
  const at = now + 500;
  const ambiguous = await store.observe(paidAlert(current, { gatewayReference: null, eventId: 'no-reference', occurredAt: at }), at);
  assert.notEqual(ambiguous.result, 'succeeded');
  const late = await store.observe({ source: 'gmail', eventId: 'old-receipt', amountPaise: old.payablePaise,
    occurredAt: at, paytmReceiptId: old.gatewayReference.toLowerCase() }, at);
  assert.notEqual(late.result, 'succeeded');
  assert.equal((await store.get('new')).status, 'pending');
  const paid = await store.observe({ source: 'gmail', eventId: 'new-receipt', amountPaise: current.payablePaise,
    occurredAt: at, paytmReceiptId: current.gatewayReference.toLowerCase() }, at);
  assert.equal(paid.result, 'succeeded');
  assert.equal((await store.get('old')).status, 'failed');
  await allocate('third', at + 1, 3);
  assert.equal((await store.get('third')).payablePaise, current.payablePaise);
});

test('a referenced payment made before cancellation can settle the old QR after amount reuse', async () => {
  for (const source of ['android', 'gmail']) {
    const db = memoryDatabase();
    const store = paymentStore({ ...config, autoConfirm: true, gmailAutoConfirm: true }, db);
    const allocate = (id, at, gatewayNumber) => db.transaction('checkoutV2', state => reserve(state, {
      key: id, id, reference: id, amount: 55099, start: 0, now: at, fingerprint: id,
      account: config.account, gatewayNumber
    }).state);

    await allocate('original', now - 3000, 1);
    const original = await store.get('original');
    await store.fail('original', now);
    await allocate('replacement', now + 1, 2);
    const replacement = await store.get('replacement');
    assert.equal(replacement.payablePaise, original.payablePaise);

    const evidence = {
      source, eventId: 'paid-before-close', amountPaise: original.payablePaise,
      occurredAt: now - 2000, precisionMs: 1,
      ...(source === 'gmail'
        ? { paytmReceiptId: original.gatewayReference.toLowerCase() }
        : { gatewayReference: original.gatewayReference, reference: '123456789012' }),
    };
    const spanning = await store.observe({ ...evidence, eventId: 'crosses-close', precisionMs: 3000 }, now + 1000);
    assert.equal(spanning.result, 'ambiguous');
    const confirmation = await store.observe(evidence, now + 1000);
    assert.equal(confirmation.result, 'succeeded');
    assert.equal(confirmation.orderId, original.id);
    assert.equal((await store.get(replacement.id)).status, 'pending');
    assert.equal(Object.values(await store.outbox()).length, 1);
    assert.deepEqual(await store.observe(evidence, now + 2000), confirmation);
    assert.equal(Object.values(await store.outbox()).length, 1);
  }
});

test('ten identical ₹499 checkouts settle by GWP only, including duplicate Gmail receipts', async () => {
  const store = paymentStore({ ...config, gmailAutoConfirm: true }, memoryDatabase());
  const orders = await Promise.all(Array.from({ length: 10 }, async (_, i) =>
    (await store.create({ ...orderInput('cart-' + i, paytmReceiptAt), amount: 49900 })).order));
  const at = paytmReceiptAt + 30000;
  const receipt = (paytmId, id, amount = '499.00') => gmailAlert(paytmReceipt({
    id, paytmId, subjectAmount: amount, bodyAmount: amount, receivedAt: at
  }), [paytmSender], 'GARENA STORE');
  const target = orders[7];
  for (const evidence of [
    receipt(target.gatewayReference, 'wrong-amount', '499.01'),
    receipt(target.id.replaceAll('-', ''), 'uuid'),
    { ...receipt(target.gatewayReference, 'late'), occurredAt: target.expiresAt }
  ]) assert.equal((await store.observe(evidence, target.expiresAt + 60000)).result, 'unmatched');
  assert.deepEqual(await store.outbox(), {});
  const outcomes = await Promise.all(['one', 'two'].map(id =>
    store.observe(receipt(target.gatewayReference, id), at)));
  assert.deepEqual(outcomes.map(x => x.result).sort(), ['duplicate', 'succeeded']);
  assert.equal(Object.keys(await store.outbox()).length, 1);
  for (const order of orders) {
    assert.equal(view(order, at).payableAmount, '499.00');
    assert.equal((await store.get(order.id)).status, order.id === target.id ? 'succeeded' : 'pending');
  }
});

test('Paytm QR fields are optional, restricted to merchant metadata and bound to the receiving VPA', () => {
  const vpa = 'paytmqrstore123@paytm';
  const valid = 'mc=5499&orgid=000000&paytmqr=STORE123';
  assert.deepEqual(paytmQrFields(vpa, undefined), {});
  assert.deepEqual(paytmQrFields(vpa, '  '), {});
  assert.deepEqual(paytmQrFields(vpa, valid), { mc: '5499', orgid: '000000', paytmqr: 'STORE123' });
  for (const fields of [
    valid.replace('5499', '549'), valid.replace('5499', '0000'), valid.replace('000000', 'abc123'),
    valid.replace('STORE123', 'OTHER'), valid.replace('paytmqr=STORE123', 'mc=1234'),
    valid + '&mode=02&sign=sample', valid + '&pa=another%40paytm', valid + '&am=1',
    valid + '&mc=1234', 'mc=5499&orgid=000000'
  ]) {
    assert.throws(() => paytmQrFields(vpa, fields), { status: 503 });
  }
  assert.throws(() => paytmQrFields('paytmqrstore123@other', valid), { status: 503 });
});

test('only the scanned Paytm QR uses mode 01 and both paths preserve merchant and order fields', async () => {
  const vpa = 'paytmqrstore123@paytm';
  const qrFields = paytmQrFields(vpa, 'mc=5499&orgid=000000&paytmqr=STORE123');
  const settings = { ...config, vpa, qrFields, name: 'Shop & Co' };
  const store = paymentStore(settings, memoryDatabase());
  const handler = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings });
  const headers = { authorization: 'Bearer ' + key, 'idempotency-key': 'paytm-qr' };
  const created = await request(handler, 'create', 'POST', {
    headers, body: { reference: 'qr-test', amount: '399.00', mc: '1234', paytmqr: 'OTHER', mode: '02', sign: 'sample' }
  });
  assert.equal(created.status, 201);
  const { id, upiUri, qr, gatewayReference, checkoutUrl } = created.json;
  const params = new URL(upiUri).searchParams;
  assert.equal(params.size, 9);
  assert.deepEqual(Object.fromEntries(params), {
    pa: vpa, pn: settings.name, ...qrFields, am: '399.00', cu: 'INR', tn: 'Order ' + gatewayReference, tr: gatewayReference
  });
  assert.equal(qr, qrDataUrl(upiUri + '&mode=01'));
  const [, token] = new URL(checkoutUrl).hash.slice(1).split('.');
  const checkout = await request(handler, 'checkout', 'POST', { body: { id, token } });
  assert.equal(checkout.json.upiUri, upiUri);
  assert.equal(checkout.json.qr, qr);
});

test('UPI instructions carry exact INR and the GWP ID from ₹1 to ₹1,00,000', async () => {
  const store = paymentStore(config, memoryDatabase());
  const handler = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => config });
  for (const amount of ['1.00', '499.00', '499.37', '100000.00']) {
    const response = await request(handler, 'create', 'POST', {
      headers: { authorization: 'Bearer ' + key, 'idempotency-key': 'exact-' + amount },
      body: { reference: 'exact-' + amount.replace('.', '-'), amount }
    });
    assert.equal(response.status, 201);
    const payment = response.json;
    assert.equal(payment.requestedAmount, amount);
    assert.equal(payment.payableAmount, amount);
    const params = new URL(payment.upiUri).searchParams;
    assert.deepEqual([...params.keys()], ['pa', 'pn', 'am', 'cu', 'tn', 'tr']);
    assert.equal(params.get('am'), amount);
    assert.equal(params.get('tr'), payment.gatewayReference);
    assert.match(payment.qr, /^data:image\/png;base64,/);
    assert.equal(payment.qr, qrDataUrl(payment.upiUri + '&mode=01'));
  }
});

test('700 orders share recovery ticks through the first tick after expiry', async () => {
  const jobs = [];
  const start = 180000 * 10000 + 120000;
  const publish = async (topic, data, options) => jobs.push({topic,data,options});
  await Promise.all(Array.from({length:700}, () => scheduleBackups({ expiresAt:start+300000 },publish,start)));
  assert.deepEqual(jobs.map(job=>job.options.delaySeconds), [60,240,420]);
  assert.ok(jobs.every(job=>job.data.kind==='mailbox' && !job.data.id));
});

test('500 independent reservations write only individual keys, mappings and orders', async () => {
  const data = new Map();
  const db = {
    async get(path) { return data.get(path); },
    async insert(path, value) {
      assert.match(path, /^checkoutV2\/(orders|gatewayOrders|idempotency)\/[^/]+$/);
      const changed = !data.has(path);
      if (changed) data.set(path, value);
      return { changed, value: data.get(path) };
    }
  };
  const store = paymentStore(config, db);
  const orders = await Promise.all(Array.from({ length: 500 }, (_, i) =>
    store.create(orderInput('batch-' + i))));
  assert.equal(new Set(orders.map(x => x.order.gatewayReference)).size, 500);
  assert.equal((await store.create(orderInput('batch-1'))).order.id, orders[1].order.id);
  await assert.rejects(store.create({ ...orderInput('batch-1'), amount: 70000 }), { status: 409 });
  assert.equal(data.size, 1500);
});

test('an interrupted write resumes on the same ID, even after maintenance or a collision', async () => {
  for (const lost of ['idempotency', 'gatewayOrders', 'orders']) {
    const db = memoryDatabase();
    const insert = db.insert.bind(db);
    let dropped = false, collision;
    db.insert = async (path, data) => {
      if (path.includes('/gatewayOrders/') && !collision) {
        collision = path;
        await insert(path, 'other-order');
      }
      const result = await insert(path, data);
      if (result.changed && !dropped && path.startsWith('checkoutV2/' + lost + '/')) {
        dropped = true;
        throw Error('lost reply');
      }
      return result;
    };
    const store = paymentStore(config, db);
    const input = orderInput('resume-' + lost);
    await assert.rejects(store.create(input), /lost reply/);
    const plan = await db.get('checkoutV2/idempotency/' + digest(input.key));
    await store.maintain(now);
    const retries = await Promise.all(Array.from({ length: 8 }, () => store.create({ ...input, now })));
    const { order } = retries[0];
    assert.equal(order.id, plan.id);
    assert.equal(order.createdAt, input.now);
    assert.equal(await db.get(collision), 'other-order');
    assert.equal(await db.get('checkoutV2/gatewayOrders/' + order.gatewayReference), order.id);
    assert.equal(new Set(retries.map(r => r.order.id)).size, 1);
    assert.equal(retries.filter(r => r.created).length, lost === 'orders' ? 0 : 1);
    await store.confirm(order.id, '123456789012', now, order.payablePaise);
    await assert.rejects(store.fail(order.id, now), { status: 409 });
    assert.equal((await store.create(input)).order.status, 'succeeded');
  }
});

test('a site disabled before the second credential check never publishes a QR', async () => {
  const db = memoryDatabase();
  const store = paymentStore(config, db);
  const id = 'a'.repeat(32);
  await db.insert('checkoutV2/sites/' + id, { id, active: false, keyHash: 'test', name: 'Site' });
  const input = { ...orderInput('website/' + id + '/one'), siteId: id, siteKeyHash: 'test' };
  await assert.rejects(store.create(input), { status: 401 });
  await db.transaction('checkoutV2/sites/' + id, site => ({ ...site, active: true, keyHash: 'rotated' }));
  await assert.rejects(store.create(input), { status: 401 });
  assert.equal(await db.get('checkoutV2/orders'), null);
});

test('five stores auto-confirm equal amounts, isolate signed retries and never replay delivered events', async () => {
  const settings = { ...config, autoConfirm: true, gmailAutoConfirm: true };
  const store = paymentStore(settings, memoryDatabase());
  const { sealHook } = await import('../server/site-hooks.mjs');
  const sites = [];
  const owners = new Map();
  const batch = [];
  for (let i = 0; i < 5; i++) {
    const id = String(i + 1).repeat(32);
    const origin = 'https://shop' + i + '.example';
    const signing = ('test-site-' + i).repeat(5);
    sites.push({ origin, signing });
    await store.createSite({ id, origin, name: 'Site ' + i, active: true,
      hook: { enabled: true, sealed: sealHook(id, origin, signing) } });
    for (let n = 0; n < 16; n++) {
      const { order } = await store.create({ ...orderInput('site-' + i + '-' + n), siteId: id, source: 'storefront' });
      owners.set(order.id, i);
      const source = n % 2 ? 'android' : 'gmail';
      const eventId = source + ':' + order.id;
      batch.push({ source, eventId, evidence: paidAlert(order, { source, eventId,
        reference: String(100000000000 + owners.size), occurredAt: now - 500 }) });
    }
  }
  const outcomes = await store.observeBatch(batch, now);
  assert.equal(outcomes.length, 80);
  assert.ok(outcomes.every(out => out.result === 'succeeded' && out.eventId));
  assert.equal(new Set(outcomes.map(out => out.eventId)).size, 80);
  await store.observeBatch(batch, now);
  assert.equal(Object.keys(await store.outbox()).length, 80);
  const deliveries = [];
  let inFlight = 0, peak = 0;
  const send = async (url, { headers, body }) => {
    const { payment, id } = JSON.parse(body);
    const owner = owners.get(payment.id);
    const { origin, signing } = sites[owner];
    const valid = url === origin + '/api/payment-webhook' &&
      headers['x-gateway-event-id'] === id && payment.status === 'succeeded' &&
      headers['x-gateway-signature'] === 'sha256=' + mac(signing, headers['x-gateway-timestamp'] + '.' + body);
    deliveries.push({ owner, id, valid });
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return { ok: owner !== 0 || deliveries.length > 80 };
  };
  await retryEvents(store, settings, now, send);
  assert.equal(deliveries.length, 80);
  assert.equal(new Set(deliveries.slice(0, 5).map(x => x.owner)).size, 5);
  assert.ok(peak <= 12);
  await retryEvents(store, settings, now + 61_000, send);
  await retryEvents(store, settings, now + 300_000, send);
  assert.equal(deliveries.length, 96);
  assert.ok(deliveries.every(x => x.valid));
  assert.ok(deliveries.slice(80).every(x => x.owner === 0));
  assert.ok(Object.values(await store.outbox()).every(x => x.deliveredAt));
});

test('a 200 HTML fallback is retried by ID, then a 204 stops delivery', async () => {
  const store = paymentStore({ ...config, autoConfirm: true }, memoryDatabase());
  const { order } = await store.create(orderInput('delivery'));
  const { eventId } = await store.observe(paidAlert(order), now);
  const jobs = [];
  const enqueue = (id, event) => scheduleRetry(id, event, async (...args) => jobs.push(args), now);
  const html = async () => new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  await sendEvent(store, config, eventId, now, html, enqueue);
  assert.equal(jobs.length, 1);
  const [topic, data, options] = jobs[0];
  assert.equal(topic, 'payment-webhook-retries');
  assert.deepEqual(data, { id: eventId });
  assert.equal(options.delaySeconds, 60);
  assert.equal((await store.outbox())[eventId].deliveredAt, undefined);
  assert.equal((await store.outbox())[eventId].lastFailure, 'html_response');
  const ok = async () => new Response(null, { status: 204 });
  await sendEvent(store, config, data.id, now + 60_000, ok, enqueue);
  assert.equal((await store.outbox())[eventId].deliveredAt, now + 60_000);
  assert.equal((await store.outbox())[eventId].lastFailure, undefined);
  assert.equal(jobs.length, 1);
});

test('registered storefront delivery gives HTTPS both verified public address families', async () => {
  const expected = [{ address: '2001:4860:4860::8888', family: 6 }, { address: '8.8.8.8', family: 4 }];
  const url = 'https://store.example.test/api/payment-webhook';
  const result = await postSiteHook(url, { signal: AbortSignal.timeout(1000), body: '{}' }, {
    async resolveHost(hostname, options) {
      assert.equal(hostname, 'store.example.test');
      assert.deepEqual(options, { all: true });
      return [expected[0], { address: '10.0.0.8', family: 4 }, expected[1]];
    },
    connect(target, { autoSelectFamily, lookup }, respond) {
      assert.equal(target, url);
      assert.equal(autoSelectFamily, true);
      const req = new EventEmitter();
      req.end = () => lookup('store.example.test', { all: true }, (error, addresses) => {
        if (error) return req.emit('error', error);
        try {
          assert.deepEqual(addresses, expected);
          respond({ statusCode: 204, headers: {}, destroy() {} });
        } catch (failure) { req.emit('error', failure); }
      });
      return req;
    }
  });
  assert.equal(result.status, 204);
  assert.equal(result.ok, true);
});

test('authenticated Gmail push is acknowledged only after queue acceptance', async () => {
  const calls = [];
  let rejectQueue = true;
  const handler = gateway({
    dbConfigured:()=>true, readSettings:()=>config, paymentStore:()=>({}),
    requireGmailPush:async()=>{ calls.push('verified'); return '98765'; },
    enqueueSync:async key=>{
      calls.push(key);
      if (rejectQueue) throw new Error('queue offline');
    }
  });
  const push = () => request(handler,'gmail-push','POST',{body:{}});
  assert.equal((await push()).status,503);
  rejectQueue=false;
  assert.equal((await push()).status,200);
  assert.deepEqual(calls,['verified','push-98765','verified','push-98765']);
});
