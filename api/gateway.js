import QRCode from 'qrcode';
import { androidAlert } from '../server/alerts.mjs';
import { fixedEqual, mac, requireBearer, secret, settings as readSettings } from '../server/config.mjs';
import { dbConfigured } from '../server/database.mjs';
import { pollGmail } from '../server/gmail.mjs';
import { amountPaise, digest, paymentStore, problem, view } from '../server/payments.mjs';
import { retryEvents, sendEvent } from '../server/webhooks.mjs';

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const referencePattern = /^[A-Za-z0-9_.:-]{1,100}$/;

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

function checkoutToken(id) {
  return mac(secret('GATEWAY_SIGNING_SECRET'), 'checkout-v2:' + id);
}

async function getOrder(store, id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw problem(400, 'Invalid order ID');
  const order = await store.get(id);
  if (!order) throw problem(404, 'Order not found');
  return order;
}

async function paymentInstructions(order, settings) {
  const result = { ...view(order), checkoutUrl: settings.origin + '/checkout.html#' + order.id + '.' + checkoutToken(order.id) };
  if (result.status !== 'pending' || order.account !== settings.account) return result;
  const args = new URLSearchParams({
    pa: settings.vpa, pn: settings.name, am: result.payableAmount, cu: 'INR', tn: 'Order ' + order.id
  });
  const upiUri = 'upi://pay?' + args.toString().replaceAll('+', '%20');
  return { ...result, upiUri, qr: await QRCode.toDataURL(upiUri, { width: 320, margin: 2 }) };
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
  const alert = snapshot && androidAlert(snapshot, device);
  if (!alert) return null;
  return alert;
}

export function gateway(deps = { paymentStore, pollGmail, retryEvents, sendEvent, dbConfigured, readSettings }) {
  return async function handler(req, res) {
    res.setHeader('cache-control', 'no-store');
    const send = (code, data) => res.status(code).json(data);
    const action = req.query.action;
    try {
      if (action === 'health' && req.method === 'GET') return send(200, { ok: true, paymentsEnabled: process.env.GATEWAY_V2_ENABLED === 'true' });
      if (!['create', 'status', 'checkout', 'android', 'confirm', 'cron'].includes(action)) throw problem(404, 'Unknown endpoint');
      if (req.method !== (action === 'cron' || action === 'status' ? 'GET' : 'POST')) throw problem(405, 'Method not allowed');
      if (process.env.GATEWAY_V2_ENABLED !== 'true' || !deps.dbConfigured()) throw problem(503, 'Gateway setup incomplete');
      const settings = deps.readSettings();
      const store = deps.paymentStore(settings);
      const now = Date.now();
      const deliver = async id => {
        try { await deps.sendEvent(store, settings, id, now); }
        catch { console.error('Webhook attempt interrupted; retained for retry'); }
      };

      if (action === 'cron') {
        requireBearer(req, 'CRON_SECRET');
        const results = await Promise.allSettled([deps.pollGmail(store, now), deps.retryEvents(store, settings, now)]);
        const [gmail, webhooks] = results;
        if (gmail.status === 'fulfilled' && gmail.value.enabled) await deps.retryEvents(store, settings, now);
        await store.maintain(now);
        return send(results.some(result => result.status === 'rejected') ? 502 : 200, {
          gmail: gmail.status === 'fulfilled' ? gmail.value : 'poll failed', webhooks: webhooks.status
        });
      }
      if (action === 'status') {
        requireBearer(req, 'GATEWAY_API_KEY');
        return send(200, view(await getOrder(store, req.query.id)));
      }
      if (action === 'checkout') {
        const data = payload(req);
        if (typeof data.id !== 'string' || !idPattern.test(data.id) || !fixedEqual(data.token, checkoutToken(data.id))) {
          throw problem(401, 'Invalid checkout token');
        }
        return send(200, await paymentInstructions(await getOrder(store, data.id), settings));
      }
      if (action === 'android') {
        const alert = readAndroid(req, payload(req), now);
        if (!alert) return send(200, { result: 'ignored' });
        const result = await store.observe(alert, now);
        await deliver(result.eventId);
        return send(200, result);
      }
      if (action === 'confirm') {
        requireBearer(req, 'GATEWAY_ADMIN_KEY');
        const data = payload(req);
        if (typeof data.id !== 'string' || !idPattern.test(data.id) ||
            typeof data.reference !== 'string' || !/^\d{12}$/.test(data.reference)) {
          throw problem(400, 'Provide a valid order ID and 12-digit UTR from Paytm or bank records');
        }
        const order = await store.confirm(data.id, data.reference, now);
        await deliver(digest(order.id + ':payment.succeeded'));
        return send(200, view(order));
      }

      requireBearer(req, 'GATEWAY_API_KEY');
      secret('GATEWAY_SIGNING_SECRET');
      const data = payload(req);
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !referencePattern.test(key) || typeof data.reference !== 'string' ||
          !referencePattern.test(data.reference) || (data.currency !== undefined && data.currency !== 'INR')) {
        throw problem(400, 'Provide an order reference, Idempotency-Key, and INR currency');
      }
      const { order, created } = await store.create({ key, reference: data.reference, amount: amountPaise(data.amount), now });
      return send(created ? 201 : 200, await paymentInstructions(order, settings));
    } catch (error) {
      if (!error.status) console.error('Gateway request failed', { action, name: error.name });
      return send(error.status || 500, { error: error.status ? error.message : 'Gateway request failed' });
    }
  };
}

export default gateway();
