import { send } from '@vercel/queue';
import { hookUrl, openHook, postSiteHook } from './site-hooks.mjs';
import { mac, secret } from './config.mjs';

const LEASE = 45_000;
const MAX_ATTEMPTS = 12;

function destination(event, settings) {
  return event.destination === 'shop'
    ? { url: settings.shopWebhook?.url, key: 'SHOP_PAYMENT_WEBHOOK_SECRET' }
    : { url: settings.webhookUrl, key: 'MERCHANT_WEBHOOK_SECRET' };
}

function routable(event, settings) {
  return event.destination === 'site' ? Boolean(event.siteId) : Boolean(destination(event, settings).url);
}

// Only the event ID leaves the durable outbox. Resolve the site and current key at delivery.
export async function scheduleRetry(id, event, publish = send, now = Date.now()) {
  if (!event || event.deliveredAt || event.failedAt) return;
  const delaySeconds = Math.max(1, Math.ceil((event.nextAt - now) / 1000));
  await publish('payment-webhook-retries', { id }, {
    delaySeconds, retentionSeconds: Math.max(86400, delaySeconds + 3600), idempotencyKey: id + '-' + event.attempts
  });
}

export async function queueVerifiedEvents(ids, publish = send) {
  // On publish failure the Gmail cursor must stay on this page. The next worker
  // can find its confirmed receipts and re-enqueue their original outbox IDs.
  await Promise.all(ids.map(id =>
    publish('payment-webhook-retries', { id }, { retentionSeconds: 86400, idempotencyKey: id + '-0' })
  ));
}

export async function sendEvent(store, settings, id, now = Date.now(), fetcher = fetch,
  schedule = fetcher === fetch && process.env.VERCEL === '1' ? scheduleRetry : null) {
  if (!id) return;
  const claim = await store.event(id, event => {
    if (!event || !routable(event, settings) || event.deliveredAt || event.failedAt ||
        event.nextAt > now || event.leaseUntil > now) return;
    return { ...event, attempts: event.attempts + 1, leaseUntil: now + LEASE };
  });
  if (!claim.changed) return claim;
  const event = claim.value;

  const timestamp = String(Math.floor(now / 1000));
  const body = JSON.stringify(event.body);
  let delivered = false;
  let failure = 'delivery_failed';
  let signal;
  try {
    const scoped = event.destination === 'site';
    let url, signingKey;
    if (event.body.siteId && scoped && event.body.siteId !== event.siteId) {
      failure = 'site_mismatch';
      throw new Error('Site mismatch');
    }
    if (scoped) {
      const site = await store.site(event.siteId);
      if (!site?.active || site.id !== event.siteId || !site.hook?.enabled) {
        failure = 'delivery_paused';
        throw new Error('Delivery paused');
      }
      url = hookUrl(site.origin);
      signingKey = openHook(site);
    } else {
      if (event.destination === 'shop' && event.body.siteId) {
        const site = await store.site(event.body.siteId);
        if (!site?.active || site.hook || !settings.shopWebhook?.origins.has(site.origin)) {
          failure = 'delivery_paused';
          throw new Error('Legacy delivery paused');
        }
      }
      const target = destination(event, settings);
      url = target.url;
      signingKey = secret(target.key);
    }
    const post = scoped && fetcher === fetch ? postSiteHook : fetcher;
    signal = AbortSignal.timeout(12_000);
    const response = await post(url, {
      method: 'POST', body, redirect: 'error', signal,
      headers: {
        'content-type': 'application/json', 'x-gateway-event-id': id, 'x-gateway-timestamp': timestamp,
        'x-gateway-signature': 'sha256=' + mac(signingKey, timestamp + '.' + body)
      }
    });
    // A storefront SPA may rewrite a missing API route to its HTML home page with HTTP 200.
    const contentType = response.headers?.get?.('content-type') ?? response.headers?.['content-type'] ?? '';
    delivered = response.ok && !/^text\/html\b/i.test(contentType);
    if (response.ok && !delivered) failure = 'html_response';
    else if (Number.isInteger(response.status) && !delivered) failure = 'http_' + response.status;
    void response.body?.cancel().catch(() => {});
  } catch {
    if (signal?.aborted) failure = 'delivery_timeout';
    // The event is already persisted. The retry job can deliver it later.
  }
  const result = await store.event(id, current => {
    if (!current || current.leaseUntil !== event.leaseUntil) return;
    const next = { ...current, leaseUntil: 0 };
    if (delivered) {
      next.deliveredAt = now;
      delete next.lastFailure;
    } else {
      next.lastFailure = failure;
      if (current.attempts >= MAX_ATTEMPTS) next.failedAt = now;
      else next.nextAt = now + Math.min(2 ** (current.attempts - 1) * 60_000, 3600_000);
    }
    return next;
  });
  if (schedule && result.changed && !delivered && !result.value.failedAt) {
    try { await schedule(id, result.value); }
    catch { console.error('Webhook retry scheduling failed; retained for maintenance'); }
  }
  return result;
}

export async function sendQueuedEvent(store, settings, id, now = Date.now(), fetcher = fetch) {
  const result = await sendEvent(store, settings, id, now, fetcher, null);
  const event = result?.value;
  if (!event || event.deliveredAt || event.failedAt || !routable(event, settings)) return;
  // Reuse the same durable queue message after a failed delivery or an
  // interrupted worker still holding the outbox lease.
  const retryAfter = Math.max(1, Math.ceil((Math.max(event.nextAt, event.leaseUntil || 0) - now) / 1000));
  throw Object.assign(new Error('Webhook delivery pending'), { retryAfter });
}

export async function retryEvents(store, settings, now = Date.now(), fetcher = fetch) {
  const started = performance.now();
  const deadline = started + 20_000;
  const events = store.dueEvents ? await store.dueEvents(now) : await store.outbox();
  const due = Object.entries(events || {}).filter(([, e]) =>
    e.body.type === 'payment.succeeded' && routable(e, settings) &&
    !e.deliveredAt && !e.failedAt && e.nextAt <= now && !(e.leaseUntil > now)
  ).sort(([, a], [, b]) => a.nextAt - b.nextAt);
  // Serve the oldest event for each destination before its second event.
  // Keep the previous concurrency bound while draining more than one wave.
  const groups = new Map();
  for (const [id, event] of due) {
    const key = event.siteId || event.destination || 'merchant';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(id);
  }
  const lanes = [...groups.values()].map(ids => ({ ids, index: 0 }));
  let cursor = 0;
  async function worker() {
    while (cursor < lanes.length && performance.now() < deadline) {
      const lane = lanes[cursor++];
      const id = lane.ids[lane.index++];
      if (lane.index < lane.ids.length) lanes.push(lane);
      try {
        // Use fresh lease and signature times on later waves.
        await sendEvent(store, settings, id, now + Math.floor(performance.now() - started), fetcher);
      } catch {
        // Durable outbox and lease expiry allow recovery on a later sweep.
        console.error('Webhook retry interrupted');
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(due.length, 12) }, worker));
}
