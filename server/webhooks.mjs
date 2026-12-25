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

export async function sendEvent(store, settings, id, now = Date.now(), fetcher = fetch) {
  if (!id) return;
  const claim = await store.event(id, event => {
    if (!event || !routable(event, settings) || event.deliveredAt || event.failedAt ||
        event.nextAt > now || event.leaseUntil > now) return;
    return { ...event, attempts: event.attempts + 1, leaseUntil: now + LEASE };
  });
  if (!claim.changed) return;
  const event = claim.value;

  const timestamp = String(Math.floor(now / 1000));
  const body = JSON.stringify(event.body);
  let delivered = false;
  try {
    const scoped = event.destination === 'site';
    let url, signingKey;
    if (scoped) {
      const site = await store.site(event.siteId);
      if (!site?.active || site.id !== event.siteId || !site.hook?.enabled) throw new Error('Delivery paused');
      url = hookUrl(site.origin);
      signingKey = openHook(site);
    } else {
      const target = destination(event, settings);
      url = target.url;
      signingKey = secret(target.key);
    }
    const post = scoped && fetcher === fetch ? postSiteHook : fetcher;
    const response = await post(url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: {
        'content-type': 'application/json', 'x-gateway-event-id': id, 'x-gateway-timestamp': timestamp,
        'x-gateway-signature': 'sha256=' + mac(signingKey, timestamp + '.' + body)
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
  const events = await store.outbox();
  const due = Object.entries(events || {}).filter(([, e]) =>
    e.body.type === 'payment.succeeded' && routable(e, settings) &&
    !e.deliveredAt && !e.failedAt && e.nextAt <= now && !(e.leaseUntil > now)
  ).sort(([, a], [, b]) => a.nextAt - b.nextAt).slice(0, 12);
  await Promise.allSettled(due.map(([id]) => sendEvent(store, settings, id, now, fetcher)));
}
