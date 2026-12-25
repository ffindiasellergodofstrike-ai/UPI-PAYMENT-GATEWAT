import { mac, secret } from './config.mjs';

const LEASE = 45_000;
const MAX_ATTEMPTS = 12;

function destination(event, settings) {
  if (event.destination === 'codashop') {
    return { url: settings.codashopWebhook?.url, key: 'CODASHOP_PAYMENT_WEBHOOK_SECRET' };
  }
  return event.destination === 'shop'
    ? { url: settings.shopWebhook?.url, key: 'SHOP_PAYMENT_WEBHOOK_SECRET' }
    : { url: settings.webhookUrl, key: 'MERCHANT_WEBHOOK_SECRET' };
}

export async function sendEvent(store, settings, id, now = Date.now(), fetcher = fetch) {
  if (!id || (!settings.webhookUrl && !settings.shopWebhook?.url && !settings.codashopWebhook?.url)) return;
  const claim = await store.event(id, event => {
    if (!event || !destination(event, settings).url || event.deliveredAt || event.failedAt ||
        event.nextAt > now || event.leaseUntil > now) return;
    return { ...event, attempts: event.attempts + 1, leaseUntil: now + LEASE };
  });
  if (!claim.changed) return;
  const event = claim.value;
  const target = destination(event, settings);
  const timestamp = String(Math.floor(now / 1000));
  const body = JSON.stringify(event.body);
  let delivered = false;
  try {
    const response = await fetcher(target.url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: {
        'content-type': 'application/json', 'x-gateway-event-id': id, 'x-gateway-timestamp': timestamp,
        'x-gateway-signature': 'sha256=' + mac(secret(target.key), timestamp + '.' + body)
      }
    });
    delivered = response.ok;
    void response.body?.cancel().catch(() => {});
  } catch {
    // The event is already persisted. The retry job can deliver it later.
  }
  return store.event(id, current => {
    if (!current || current.leaseUntil !== event.leaseUntil) return;
    const next = { ...current, leaseUntil: 0 };
    if (delivered) next.deliveredAt = now;
    else if (current.attempts >= MAX_ATTEMPTS) next.failedAt = now;
    else next.nextAt = now + Math.min(2 ** (current.attempts - 1) * 60_000, 3600_000);
    return next;
  });
}

export async function retryEvents(store, settings, now = Date.now(), fetcher = fetch) {
  if (!settings.webhookUrl && !settings.shopWebhook?.url && !settings.codashopWebhook?.url) return;
  const events = await store.outbox();
  const due = Object.entries(events || {}).filter(([, e]) =>
    e.body.type === 'payment.succeeded' && destination(e, settings).url &&
    !e.deliveredAt && !e.failedAt && e.nextAt <= now && !(e.leaseUntil > now)
  ).sort(([, a], [, b]) => a.nextAt - b.nextAt).slice(0, 12);
  await Promise.allSettled(due.map(([id]) => sendEvent(store, settings, id, now, fetcher)));
}
