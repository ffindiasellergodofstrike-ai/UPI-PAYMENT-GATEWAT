import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/checkout.js', import.meta.url), 'utf8');

test('hosted checkout checks at open, fallback and expiry without status requests on UPI app switches', async () => {
  const elements = new Map();
  const events = new Map();
  const timers = new Map();
  const pending = { status: 'pending', expiresAt: 300_000, requestedAmount: '499.00', payableAmount: '499.00',
    upiUri: 'upi://pay?am=499.00', qr: 'data:image/png;base64,YQ==' };
  const replies = [pending, pending, { ...pending, status: 'expired' }, { ...pending, status: 'succeeded' }];
  let elapsed = 0;
  let requests = 0;
  let timerId = 0;
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      removeAttribute(name) { delete this[name]; },
      addEventListener(event, callback) { events.set(id + '.' + event, callback); }
    });
    return elements.get(id);
  }
  function timer(callback, delay, repeat) {
    const id = ++timerId;
    timers.set(id, { callback, delay, repeat, at: elapsed + delay });
    return id;
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(until) {
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      const [id, job] = next;
      elapsed = job.at;
      if (job.repeat) job.at += job.delay;
      else timers.delete(id);
      job.callback();
      await settle();
    }
    elapsed = until;
  }
  const document = { getElementById: element, hidden: false, addEventListener(name, fn) { events.set(name, fn); } };
  runInNewContext(script, {
    document, location: { hash: '#12345678-1234-1234-1234-123456789abc.' + 'a'.repeat(64) },
    Date: { now: () => elapsed }, AbortSignal, URL,
    setTimeout: (fn, delay) => timer(fn, delay, false), setInterval: (fn, delay) => timer(fn, delay, true),
    clearInterval: id => timers.delete(id),
    fetch: async path => {
      assert.equal(path, '/api/gateway?action=checkout');
      const order = replies[requests++];
      assert.ok(order);
      return { ok: true, json: async () => order };
    }
  });
  await settle();
  assert.equal(requests, 1);
  assert.equal(element('payment').hidden, false);
  for (let i = 0; i < 20; i++) {
    document.hidden = true;
    events.get('visibilitychange')?.();
    document.hidden = false;
    events.get('visibilitychange')?.();
  }
  await advance(29_000);
  assert.equal(requests, 1);
  await advance(299_000);
  assert.equal(requests, 2);
  await advance(310_000);
  assert.equal(requests, 3);
  assert.equal(element('payment').hidden, true);
  await events.get('check.click')();
  assert.equal(requests, 4);
  assert.equal(element('payment-heading').textContent, 'Payment successful');
});
