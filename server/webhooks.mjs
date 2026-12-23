import { mac, secret } from './config.mjs';

const LEASE = 45_000;
const MAX_ATTEMPTS = 12;

export async function sendEvent(store, settings, id, now = Date.now(), fetcher = fetch) {
  if (!id || !settings.webhookUrl) return;
  const claim = await store.event(id, event => {
    if (!event || event.deliveredAt || event.failedAt || event.nextAt > now || event.leaseUntil > now) return;
    return { ...event, attempts: event.attempts + 1, leaseUntil: now + LEASE };
  });
  if (!claim.changed) return;
  const event = claim.value;
  const timestamp = String(Math.floor(now / 1000));
  const body = JSON.stringify(event.body);
  let delivered = false;
  try {
    const response = await fetcher(settings.webhookUrl, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: {
        'content-type': 'application/json', 'x-gateway-event-id': id, 'x-gateway-timestamp': timestamp,
        'x-gateway-signature': 'sha256=' + mac(secret('MERCHANT_WEBHOOK_SECRET'), timestamp + '.' + body)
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
  if (!settings.webhookUrl) return;
  const events = await store.outbox();
  const due = Object.entries(events || {}).filter(([, e]) =>
    e.body.type === 'payment.succeeded' && !e.deliveredAt && !e.failedAt && e.nextAt <= now && !(e.leaseUntil > now)
  ).sort(([, a], [, b]) => a.nextAt - b.nextAt).slice(0, 12);
  await Promise.allSettled(due.map(([id]) => sendEvent(store, settings, id, now, fetcher)));
}
