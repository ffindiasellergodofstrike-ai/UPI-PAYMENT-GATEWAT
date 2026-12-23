import { randomBytes } from 'node:crypto';
import { fixedEqual, mac, secret } from './config.mjs';
import { merchantView, money, problem } from './payments.mjs';

const COOKIE = '__Host-upi_merchant';
const SESSION_SECONDS = 2 * 60 * 60;

export function requireSameOrigin(req) {
  const host = req.headers.host;
  if (typeof host !== 'string' || req.headers.origin !== 'https://' + host) {
    throw problem(403, 'Use the merchant dashboard on the gateway domain');
  }
}

export function openSession(res, key, now) {
  if (!fixedEqual(key, secret('GATEWAY_ADMIN_KEY'))) throw problem(401, 'Incorrect dashboard key');
  const value = String(Math.floor(now / 1000) + SESSION_SECONDS) + '.' + randomBytes(16).toString('hex');
  setCookie(res, value + '.' + mac(secret('GATEWAY_ADMIN_KEY'), 'dashboard:' + value), SESSION_SECONDS);
}

export function closeSession(res) {
  setCookie(res, '', 0);
}

function setCookie(res, value, seconds) {
  res.setHeader('set-cookie', COOKIE + '=' + value + '; Path=/; Max-Age=' + seconds + '; Secure; HttpOnly; SameSite=Strict');
}

export function requireSession(req, now = Date.now()) {
  const key = secret('GATEWAY_ADMIN_KEY');
  const cookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
  const token = cookie.split(';').map(value => value.trim()).find(value => value.startsWith(COOKIE + '='));
  const raw = token?.slice(COOKIE.length + 1);
  const [expires, nonce, signature] = raw?.split('.') ?? [];
  const current = Math.floor(now / 1000);
  if (!raw || !/^\d{10}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(raw) ||
      Number(expires) <= current || Number(expires) > current + SESSION_SECONDS ||
      !fixedEqual(signature, mac(key, 'dashboard:' + expires + '.' + nonce))) {
    throw problem(401, 'Sign in to the merchant dashboard');
  }
}

export function matchingOrders(orders, query, now) {
  const validStatuses = ['all', 'pending', 'succeeded', 'expired', 'failed'];
  const status = query.status ?? 'all';
  const page = Number(query.page ?? 1);
  const search = query.search ?? '';
  const website = query.website ?? 'all';
  if (!validStatuses.includes(status) || !Number.isSafeInteger(page) || page < 1 ||
      typeof search !== 'string' || search.length > 100 || typeof website !== 'string' ||
      !/^(all|legacy|[a-f0-9]{32})$/.test(website)) throw problem(400, 'Invalid order filter');
  const records = Object.values(orders ?? {}).filter(order =>
    website === 'all' || (website === 'legacy' ? !order.siteId : order.siteId === website));
  const collectedPaise = records.reduce((total, order) =>
    total + (order.status === 'succeeded' ? order.payablePaise : 0), 0);
  const all = records.map(order => ({
    ...merchantView(order, now), source: order.source ?? 'api',
    ...(order.siteId && { siteId: order.siteId, siteName: order.siteName }),
    utr: order.confirmedReference ?? order.observedReference ?? null,
    reviewReason: order.reviewReason ?? null,
    canClose: order.status === 'pending',
    legacyAndroidMatch: order.status === 'detected' && order.matchUntil === undefined &&
      order.verification === 'android_notification'
  })).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const counts = Object.fromEntries(validStatuses.map(key => [key, 0]));
  const needle = search.trim().toLowerCase();
  const filtered = all.filter(order => {
    counts[order.status]++;
    return (status === 'all' || order.status === status) &&
      [order.id, order.gatewayReference, order.reference, order.siteName, order.utr, order.customer?.name, order.customer?.mobile,
        order.customer?.email].some(value => value?.toLowerCase().includes(needle));
  });
  counts.all = all.length;
  return { filtered, counts, collectedPaise, page };
}

export function orderList(orders, query, now) {
  const { filtered, counts, collectedPaise, page } = matchingOrders(orders, query, now);
  const pageSize = 15;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages);
  return {
    orders: filtered.slice((current - 1) * pageSize, current * pageSize),
    counts, collectedAmount: money(collectedPaise), page: current, pages
  };
}

// Only project the diagnostic fields needed for troubleshooting. No payer
// names, notification text, transaction references or signing material.
export function observerLog(alerts, now, source = 'android') {
  return Object.values(alerts ?? {})
    .filter(row => row.source === source && row.at >= now - 48 * 3600_000)
    .sort((a, b) => b.at - a.at).slice(0, 50)
    .map(row => ({
      amount: row.amountPaise ? money(row.amountPaise) : null,
      paymentAt: row.paymentAt ?? (source === 'gmail' ? row.occurredAt ?? null : null),
      precisionMs: row.paymentPrecisionMs ?? null, postedAt: row.postedAt ?? null, at: row.at,
      result: row.result, reason: row.reason ?? null, orderId: row.orderId ?? null,
      ...(row.gatewayReference && { gatewayReference: row.gatewayReference })
    }));
}
