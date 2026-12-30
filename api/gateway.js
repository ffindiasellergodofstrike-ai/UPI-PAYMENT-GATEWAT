import { storageHealth } from '../server/storage.mjs';
import { waitUntil } from '@vercel/functions';
import { scheduleBackups, enqueueSync } from '../server/backups.mjs';
import { openHook, sealHook } from '../server/site-hooks.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { qrDataUrl } from '../server/qr.mjs';
import { androidAlert } from '../server/alerts.mjs';
import { fixedEqual, mac, requireBearer, secret, settings as readSettings, verificationModes } from '../server/config.mjs';
import { closeSession, openSession, observerLog, orderList, requireSameOrigin, requireSession } from '../server/dashboard.mjs';
import { customerDetails } from '../server/customer.mjs';
import { dbConfigured } from '../server/database.mjs';
import { pollGmail, requireGmailPush, watchGmail } from '../server/gmail.mjs';
import { amountPaise, digest, gatewayReferencePattern, merchantView, paymentStore, problem, view } from '../server/payments.mjs';
import { retryEvents, sendEvent } from '../server/webhooks.mjs';
import { newSiteKey, siteCredential, siteDetails, siteReturnUrl, siteUpdate, siteView } from '../server/storefronts.mjs';

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const referencePattern = /^[A-Za-z0-9_.:-]{1,100}$/;
const dashboardActions = ['dashboard-login', 'dashboard-logout', 'dashboard-orders', 'dashboard-alerts', 'dashboard-create',
  'dashboard-link', 'dashboard-confirm', 'dashboard-fail', 'dashboard-recheck', 'dashboard-gmail',
  'dashboard-site-read', 'dashboard-site-create', 'dashboard-site-update'];

function payload(req) {
  let data = req.body;
  if (Buffer.isBuffer(data)) data = data.toString('utf8');
  if (typeof data === 'string') {
    if (data.length > 16_384) throw problem(413, 'Request too large');
    try { data = JSON.parse(data); } catch { throw problem(400, 'Invalid JSON'); }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw problem(400, 'Expected a JSON object');
  if (JSON.stringify(data).length > 16_384) throw problem(413, 'Request too large');
  return data;
}

function merchantCredential(req) {
  const bearer = req.headers.authorization;
  if (typeof bearer === 'string' && bearer.startsWith('Bearer gw_site_')) {
    const { id, keyHash } = siteCredential(bearer.slice(7));
    return { source: 'storefront', siteId: id, siteKeyHash: keyHash };
  }
  const shopKey = secret('GARENA_SHOP_API_KEY', false);
  if (shopKey && fixedEqual(bearer, 'Bearer ' + shopKey)) return { source: 'garena-shop' };
  requireBearer(req, 'GATEWAY_API_KEY');
  return { source: 'api' };
}

// Garena Shop polls its own orders. It has no access to the other merchant's data.
async function merchantIdentity(req, store) {
  const { source, siteId, siteKeyHash } = merchantCredential(req);
  if (!siteId) return { source };
  const site = await store.site(siteId);
  if (!site?.active || !fixedEqual(siteKeyHash, site.keyHash)) throw problem(401, 'Unauthorized');
  return { source, site };
}

async function merchantOrder(req, store, id) {
  const { source, site } = await merchantIdentity(req, store);
  const order = typeof id === 'string' && gatewayReferencePattern.test(id)
    ? await store.getByGatewayReference(id) : await getOrder(store, id);
  if (!order || (order.siteId ?? null) !== (site?.id ?? null) ||
      (order.source === 'garena-shop') !== (source === 'garena-shop')) throw problem(404, 'Order not found');
  return order;
}

function botView(order, now) {
  return { ...view(order, now), siteId: order.siteId ?? null, source: order.source ?? 'api' };
}

async function readBotOrders(store, query, now) {
  if (!store.botOrders) throw problem(503, 'Order lookup unavailable');
  if (query.id !== undefined) {
    const id = query.id;
    if (typeof id !== 'string' || (!gatewayReferencePattern.test(id) && !idPattern.test(id))) {
      throw problem(400, 'Invalid order ID');
    }
    const [order] = await store.botOrders({ lookup: id });
    if (!order) throw problem(404, 'Order not found');
    return botView(order, now);
  }
  const limit = Number(query.limit ?? 50);
  const cursor = query.cursor ?? '0:';
  const match = typeof cursor === 'string' && /^(\d{1,16}):([a-f0-9-]{36})?$/.exec(cursor);
  const createdAt = match && Number(match[1]);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !match || !Number.isSafeInteger(createdAt) || (match[2] ? !idPattern.test(match[2]) : cursor !== '0:')) {
    throw problem(400, 'Invalid order cursor or limit');
  }
  const page = await store.botOrders({ createdAt, id: match[2] ?? '', limit });
  const orders = page.slice(0, limit).map(order => botView(order, now));
  const last = orders.at(-1);
  return { orders, nextCursor: page.length > limit ? last.createdAt + ':' + last.id : null };
}

function checkoutToken(id) {
  return mac(secret('GATEWAY_SIGNING_SECRET'), 'checkout-v2:' + id);
}

async function getOrder(store, id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw problem(400, 'Invalid order ID');
  const order = await store.get(id);
  if (!order) throw problem(404, 'Order not found');
  return order;
}

function paymentInstructions(order, settings) {
  const result = { ...view(order), checkoutUrl: settings.origin + '/checkout.html#' + order.id + '.' + checkoutToken(order.id) };
  if (order.status !== 'pending' || result.status !== 'pending' || order.account !== settings.account) return result;
  const args = new URLSearchParams({
    pa: settings.vpa, pn: settings.name, ...settings.qrFields, am: result.payableAmount, cu: 'INR',
    tn: 'Order ' + (order.gatewayReference ?? order.id), ...(order.gatewayReference && { tr: order.gatewayReference })
  });
  const upiUri = 'upi://pay?' + args.toString().replaceAll('+', '%20');
  // Only the scanned QR uses initiation mode 01. The app button opens an intent.
  return { ...result, upiUri, qr: qrDataUrl(upiUri + '&mode=01') };
}

function readAndroid(req, data, now) {
  const device = data.deviceId;
  if (!process.env.ANDROID_DEVICE_ID || !fixedEqual(device, process.env.ANDROID_DEVICE_ID)) throw problem(401, 'Unknown observer');
  const timestamp = req.headers['x-observer-timestamp'];
  if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 120_000 ||
      typeof data.payload !== 'string' || !fixedEqual(req.headers['x-observer-signature'],
        mac(secret('ANDROID_OBSERVER_SECRET'), device + '.' + timestamp + '.' + data.payload))) {
    throw problem(401, 'Invalid observer signature');
  }
  let snapshot;
  try { snapshot = JSON.parse(data.payload); } catch { throw problem(400, 'Invalid observer payload'); }
  const diagnostic = {};
  const evidence = snapshot && androidAlert(snapshot, device, diagnostic);
  if (!evidence && !diagnostic.reason) return null;
  return {
    source: 'android', eventId: device + ':' + snapshot.id, evidence,
    diagnostic: { ...diagnostic, postedAt: snapshot.postedAt }
  };
}

export function gateway(deps = { paymentStore, pollGmail, retryEvents, sendEvent, dbConfigured, readSettings, scheduleBackups, enqueueSync }) {
  return async function handler(req, res) {
    res.setHeader('cache-control', 'no-store');
    const action = req.query.action;
    const isCreate = action === 'create' || action === 'dashboard-create';
    const started = performance.now();
    const timings = isCreate ? {} : undefined;
    const requestId = isCreate ? randomUUID() : undefined;
    const vercelId = /^[\w:.-]{1,140}$/.test(req.headers?.['x-vercel-id'] || '') ? req.headers['x-vercel-id'] : undefined;
    if (requestId) res.setHeader('x-gateway-request-id', requestId);
    const send = (code, data) => {
      const durationMs = Math.round(performance.now() - started);
      if (isCreate && (code >= 500 || durationMs >= 1000 || timings.supabaseAttempts > 1 ||
          process.env.GATEWAY_TRACE_CREATES === 'true')) {
        const log = code >= 500 ? console.warn : console.info;
        log(JSON.stringify({ event: 'gateway.create', requestId, vercelId, action, status: code, durationMs, ...timings }));
      }
      return res.status(code).json(data);
    };
    const dashboard = dashboardActions.includes(action);
    try {
      if (action === 'storage-check' && req.method === 'POST') {
        requireBearer(req, 'GATEWAY_ADMIN_KEY');
        const report = await storageHealth();
        return send(report.supabase && report.distinct ? 200 : 503,report);
      }
      if (action === 'bot-orders') {
        if (req.method !== 'GET') throw problem(405, 'Method not allowed');
        if (!secret('GATEWAY_BOT_READ_KEY', false)) throw problem(503, 'Order lookup unavailable');
        requireBearer(req, 'GATEWAY_BOT_READ_KEY');
        return send(200, await readBotOrders(deps.paymentStore({}), req.query, Date.now()));
      }
      if (action === 'health' && req.method === 'GET') return send(200, { ok: true, paymentsEnabled: process.env.GATEWAY_V2_ENABLED === 'true' });
      if (!dashboard && !['create', 'status', 'verify', 'checkout', 'android', 'gmail-push', 'confirm', 'fail', 'cron'].includes(action)) throw problem(404, 'Unknown endpoint');
      const read = ['dashboard-site-read', 'cron', 'status', 'dashboard-orders', 'dashboard-alerts', 'dashboard-gmail'].includes(action);
      if (req.method !== (read ? 'GET' : 'POST')) throw problem(405, 'Method not allowed');
      const { autoConfirm, gmailAutoConfirm } = verificationModes();
      if (action === 'android' && !autoConfirm) return send(200, { result: 'ignored', reason: 'android_disabled' });
      if (action === 'gmail-push' && !gmailAutoConfirm) return send(200, { received: true, reason: 'gmail_disabled' });
      const now = Date.now();
      if (dashboard) {
        if (!read) requireSameOrigin(req);
        if (action === 'dashboard-login') {
          openSession(res, payload(req).key, now);
          return send(200, { signedIn: true });
        }
        if (action === 'dashboard-logout') {
          closeSession(res);
          return send(200, { signedIn: false });
        }
        requireSession(req, now);
      }
      const enabled = process.env.GATEWAY_V2_ENABLED === 'true';
      if (!deps.dbConfigured() || (!enabled && !['dashboard-orders', 'dashboard-alerts', 'dashboard-gmail', 'cron',
        'dashboard-site-read', 'dashboard-site-create', 'dashboard-site-update'].includes(action))) {
        throw problem(503, 'Gateway setup incomplete');
      }
      const settings = deps.readSettings();
      const store = deps.paymentStore(settings);
      if (action === 'dashboard-alerts') return send(200, { alerts: observerLog(await store.alerts(), now) });
      if (action === 'dashboard-gmail') return send(200, {
        alerts: observerLog(await store.alerts(), now, 'gmail'),
        configured: ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_ALERT_SENDERS'].every(key => Boolean(process.env[key])),
        pushConfigured: ['GMAIL_PUBSUB_TOPIC', 'GMAIL_PUBSUB_AUDIENCE', 'GMAIL_PUBSUB_SERVICE_ACCOUNT', 'GMAIL_PUBSUB_SUBSCRIPTION',
          'GMAIL_MAILBOX'].every(key => Boolean(process.env[key])),
        autoConfirm: Boolean(settings.gmailAutoConfirm)
      });
      if (action === 'dashboard-orders') {
        const [orders, sites] = await Promise.all([store.orders(), store.sites()]);
        return send(200, { ...orderList(orders, req.query, now), paymentsEnabled: enabled,
          sites: Object.values(sites ?? {}).map(siteView), deviceId: process.env.ANDROID_DEVICE_ID || null });
      }
      if (action === 'dashboard-site-read') {
        const id = req.query.id;
        if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw problem(400, 'Invalid website');
        const site = await store.site(id);
        if (!site) throw problem(404, 'Website not found');
        if (site.hook?.enabled) {
          try { openHook(site); }
          catch { throw problem(409, 'Stored secret unreadable. Re-enter the website signing secret.'); }
        }
        return send(200, { site: siteView(site) });
      }
      if (action === 'dashboard-site-create') {
        const details = siteDetails(payload(req));
        const id = randomBytes(16).toString('hex');
        const apiKey = newSiteKey(id);
        const site = await store.createSite({ id, ...details, active: true, keyHash: digest(apiKey) });
        return send(201, { site: siteView(site), apiKey });
      }
      if (action === 'dashboard-site-update') {
        const data = payload(req);
        const update = siteUpdate(data);
        if (update.operation === 'webhook' && data.signingSecret) {
          const current = await store.site(update.id);
          if (!current) throw problem(404, 'Website not found');
          update.sealed = sealHook(current.id, current.origin, data.signingSecret);
        }
        const isHook = ['webhook', 'webhook-off'].includes(update.operation);
        if (isHook) update.revision ??= randomBytes(16).toString('hex');
        const apiKey = update.operation === 'rotate' ? newSiteKey(update.id) : null;
        const site = await store.updateSite({ ...update, ...(apiKey && { keyHash: digest(apiKey) }) });
        if (isHook) {
          const saved = await store.site(update.id);
          if (saved?.hook?.revision !== update.revision || saved.hook.enabled !== (update.operation === 'webhook') ||
              saved.hook.sealed !== site.hook.sealed) {
            throw problem(409, 'Save could not be confirmed. Check saved status before retrying.');
          }
          if (saved.hook.enabled) {
            try { openHook(saved); }
            catch { throw problem(409, 'Stored secret unreadable. Re-enter the website signing secret.'); }
          }
          return send(200, { site: siteView(saved) });
        }
        return send(200, { site: siteView(site), ...(apiKey && { apiKey }) });
      }
      if (action === 'dashboard-link') return send(200, await paymentInstructions(await getOrder(store, payload(req).id), settings));
      if (action === 'dashboard-fail') {
        const order = await getOrder(store, payload(req).id);
        return send(200, view(await store.fail(order.id, now), now));
      }
      const deliver = async id => {
        if (!id) return;
        try { await deps.sendEvent(store, settings, id, Date.now()); }
        catch { console.error('Webhook attempt interrupted; retained for retry'); }
      };
      const scanGmail = async key => {
        if (!deps.enqueueSync) return deps.pollGmail(store, now, undefined, ids => Promise.all(ids.map(deliver)));
        try { await deps.enqueueSync(key); }
        catch { throw problem(503, 'Gmail queue unavailable. Retry delivery.'); }
        return { enabled: true, queued: true };
      };

      if (action === 'dashboard-recheck') {
        const { id } = await getOrder(store, payload(req).id);
        const order = await store.recheckLegacyAndroid(id, now);
        await deliver(digest(order.id + ':payment.succeeded'));
        return send(200, view(order, now));
      }
      if (action === 'cron') {
        requireBearer(req, 'CRON_SECRET');
        if (!enabled) return send(200, { maintenance: 'skipped while payments are disabled' });
        const results = await Promise.allSettled([
          gmailAutoConfirm ? scanGmail('maintenance-' + now) : { enabled: false }, deps.retryEvents(store, settings, now),
          gmailAutoConfirm && process.env.GMAIL_PUBSUB_TOPIC ? (deps.watchGmail ?? watchGmail)() : { enabled: false }
        ]);
        const [gmail, webhooks, watch] = results;
        await store.maintain(now);
        return send(results.some(result => result.status === 'rejected') ? 502 : 200, {
          gmail: gmail.status === 'fulfilled' ? gmail.value : 'poll failed', webhooks: webhooks.status,
          gmailWatch: watch.status === 'fulfilled' ? watch.value : 'watch renewal failed'
        });
      }
      if (action === 'gmail-push') {
        const history = await (deps.requireGmailPush ?? requireGmailPush)(req, payload(req));
        await scanGmail('push-' + history);
        return send(200, { received: true });
      }
      if (action === 'verify') {
        const data = payload(req);
        const order = await merchantOrder(req, store, data.id);
        if (typeof data.reference !== 'string' || !referencePattern.test(data.reference) || data.currency !== 'INR') {
          throw problem(400, 'Provide the original order reference, payable amount, and INR currency');
        }
        if (order.reference !== data.reference || order.payablePaise !== amountPaise(data.payableAmount)) {
          throw problem(409, 'Order details do not match');
        }
        const payment = view(order, now);
        return send(200, { ...payment, verified: payment.status === 'succeeded' });
      }
      if (action === 'status') {
        const order = await merchantOrder(req, store, req.query.id);
        if (req.query.qr === '1' && (order.siteId || order.source === 'garena-shop')) return send(200, await paymentInstructions(order, settings));
        if (order.source === 'garena-shop') return send(200, view(order, now));
        return send(200, merchantView(order, now));
      }
      if (action === 'fail') {
        const data = payload(req);
        const order = await merchantOrder(req, store, data.id);
        if ((order.siteId || order.source === 'garena-shop') && data.reference !== order.reference) throw problem(409, 'Order mismatch');
        return send(200, view(await store.fail(order.id, now), now));
      }
      if (action === 'checkout') {
        const data = payload(req);
        if (typeof data.id !== 'string' || !idPattern.test(data.id) || !fixedEqual(data.token, checkoutToken(data.id))) {
          throw problem(401, 'Invalid checkout token');
        }
        const order = await getOrder(store, data.id);
        return send(200, { ...await paymentInstructions(order, settings),
          merchantName: order.account === settings.account ? settings.name : null,
          ...(order.siteName && { siteName: order.siteName }), ...(order.returnUrl && { returnUrl: order.returnUrl }) });
      }
      if (action === 'android') {
        const alert = readAndroid(req, payload(req), now);
        if (!alert) return send(200, { result: 'ignored' });
        const [result] = await store.observeBatch([alert], now);
        await deliver(result.eventId);
        return send(200, result);
      }
      if (action === 'confirm' || action === 'dashboard-confirm') {
        if (!dashboard) requireBearer(req, 'GATEWAY_ADMIN_KEY');
        const data = payload(req);
        if (typeof data.id !== 'string' || !idPattern.test(data.id) ||
            typeof data.reference !== 'string' || !/^\d{12}$/.test(data.reference)) {
          throw problem(400, 'Provide a valid order ID and 12-digit UTR from Paytm or bank records');
        }
        const verifiedAmount = dashboard || data.verifiedAmount !== undefined ? amountPaise(data.verifiedAmount) : null;
        const order = await store.confirm(data.id, data.reference, now, verifiedAmount);
        await deliver(digest(order.id + ':payment.succeeded'));
        return send(200, view(order));
      }

      secret('GATEWAY_SIGNING_SECRET');
      const data = payload(req);
      let identity = dashboard ? { source: 'dashboard' } : merchantCredential(req);
      if (dashboard && data.siteId) {
        if (typeof data.siteId !== 'string' || !/^[a-f0-9]{32}$/.test(data.siteId)) throw problem(400, 'Invalid website');
        identity = { source: 'dashboard', siteId: data.siteId };
      }
      const { source, siteId, siteKeyHash } = identity;
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !referencePattern.test(key) || typeof data.reference !== 'string' ||
          !referencePattern.test(data.reference) || (data.currency !== undefined && data.currency !== 'INR')) {
        throw problem(400, 'Provide an order reference, Idempotency-Key, and INR currency');
      }
      const customer = customerDetails(data.customer);
      const { order, created } = await store.create({
        // Slash is outside the public idempotency key alphabet.
        key: siteId ? 'website/' + siteId + '/' + key : source === 'garena-shop' ? 'garena-shop/' + key : key,
        siteId, siteKeyHash, returnUrl: siteReturnUrl(data.returnUrl, siteId),
        reference: data.reference, amount: amountPaise(data.amount), customer, now, source
      }, timings);
      if (gmailAutoConfirm && deps.scheduleBackups && order.status === 'pending' && order.expiresAt > Date.now()) {
        waitUntil(deps.scheduleBackups(order).catch(() => console.error('Gmail scheduling failed')));
      }
      const qrStarted = performance.now();
      const instructions = paymentInstructions(order, settings);
      timings.qrMs = Math.round(performance.now() - qrStarted);
      return send(created ? 201 : 200, { ...instructions, customer: order.customer ?? null });
    } catch (error) {
      if (isCreate) {
        timings.failure = error.reason || (error.status ? 'request_rejected' : 'internal');
        if (error.httpStatus) timings.supabaseStatus = error.httpStatus;
        if (error.upstreamCode) timings.supabaseCode = error.upstreamCode;
        if (error.retryAfter) res.setHeader('retry-after', String(error.retryAfter));
      }
      if (!error.status) console.error('Gateway request failed', { action, name: error.name });
      return send(error.status || 500, { error: error.status ? error.message : 'Gateway request failed' });
    }
  };
}

export default gateway();
