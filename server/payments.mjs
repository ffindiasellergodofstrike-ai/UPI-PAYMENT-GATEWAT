import { distributed, supabaseStore } from './storage.mjs';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { get, insert, transaction } from './database.mjs';

const ROOT = 'checkoutV2';
const DAY = 86_400_000;
const CHECKOUT_WINDOW = 5 * 60_000;
const UNPAID_RETENTION = 7 * DAY;
const GATEWAY_REFERENCE_SPACE = 100_000_000_000_000;
export const gatewayReferencePattern = /^GWP\d{14}$/;
export const digest = value => createHash('sha256').update(value).digest('hex');
export const money = paise => (paise / 100).toFixed(2);
export const problem = (status, message) => Object.assign(new Error(message), { status });

export function amountPaise(value) {
  if (typeof value !== 'string' || !/^(?:[1-9]\d{0,5}|0)(?:\.\d{1,2})?$/.test(value)) {
    throw problem(400, 'Send the INR amount as a decimal string');
  }
  const [rupees, fraction = ''] = value.split('.');
  const result = Number(rupees) * 100 + Number(fraction.padEnd(2, '0'));
  if (result < 100 || result > 10_000_000) throw problem(400, 'Amount must be between ₹1.00 and ₹1,00,000.00');
  return result;
}

function matchUntil(order) {
  return order.matchUntil ?? order.expiresAt;
}

function closedEvidenceEnd(order) {
  if (!order.gatewayReference || !Number.isSafeInteger(order.failedAt)) return null;
  return Math.min(matchUntil(order), order.failedAt);
}

function usedBefore(state, order) {
  return Object.values(state.orders).some(previous => previous.account === order.account &&
    previous.payablePaise === order.payablePaise && previous.createdAt < order.createdAt);
}

export function view(order, now = Date.now()) {
  const { id, reference, requestedPaise, payablePaise, createdAt, expiresAt, verification } = order;
  const status = order.status === 'detected' ? 'pending' : order.status;
  return {
    id, reference, requestedAmount: money(requestedPaise), payableAmount: money(payablePaise),
    ...(order.gatewayReference && { gatewayReference: order.gatewayReference }),
    currency: 'INR', createdAt, expiresAt, matchUntil: matchUntil(order),
    verification: status === 'succeeded' ? verification ?? null : null, succeededAt: order.succeededAt ?? null,
    status: status === 'pending' && now >= expiresAt ? 'expired' : status
  };
}

export function merchantView(order, now = Date.now()) {
  return { ...view(order, now), customer: order.customer ?? null };
}

function initialize(state) {
  state ??= {};
  for (const key of ['orders', 'idempotency', 'slots', 'alerts', 'references', 'gatewayOrders', 'outbox', 'sites']) state[key] ??= {};
  return state;
}

function checkReservationSite(input, site) {
  if (input.siteId && (!site?.active || (input.siteKeyHash && site.keyHash !== input.siteKeyHash))) {
    if (input.source === 'dashboard') throw problem(400, 'Choose an active website');
    throw problem(401, 'Website is unavailable or its key changed');
  }
  if (input.returnOrigin && input.returnOrigin !== site?.origin) {
    throw problem(400, 'Return URL must use the registered website origin');
  }
}

function gatewayReference(number) {
  return 'GWP' + String(number).padStart(14, '0');
}

function pendingOrder(input, reference, site) {
  const expiresAt = input.now + CHECKOUT_WINDOW;
  return {
    id: input.id, reference: input.reference, requestedPaise: input.amount, payablePaise: input.amount,
    createdAt: input.now, expiresAt, matchUntil: expiresAt,
    status: 'pending', account: input.account, source: input.source ?? 'api',
    gatewayReference: reference,
    ...(input.siteId && { siteId: input.siteId }),
    ...(site && { siteName: site.name }),
    ...(input.returnUrl && { returnUrl: input.returnUrl }),
    ...(input.customer && { customer: input.customer })
  };
}

export function reserve(state, input) {
  state = initialize(state);
  const site = input.siteId && state.sites[input.siteId];
  checkReservationSite(input, site);
  const previous = state.idempotency[input.key];
  if (previous) {
    if (previous.fingerprint !== input.fingerprint) throw problem(409, 'Idempotency key already used with different input');
    return { state, id: previous.id, created: false };
  }
  let number = input.gatewayNumber ?? randomInt(GATEWAY_REFERENCE_SPACE);
  let reference;
  do {
    reference = gatewayReference(number);
    number = (number + 1) % GATEWAY_REFERENCE_SPACE;
  } while (state.gatewayOrders[reference]);
  state.gatewayOrders[reference] = input.id;
  state.orders[input.id] = pendingOrder(input, reference, site);
  state.idempotency[input.key] = { id: input.id, fingerprint: input.fingerprint };
  return { state, id: input.id, created: true };
}

// Keep reservation bursts from exhausting sockets needed by status and webhook requests.
// This bound is per function instance, not a project-wide Firebase quota.
const waiting = [];
let active = 0;
function reservationBusy() {
  return Object.assign(problem(503, 'Gateway busy. Retry with the same key.'), { reason: 'reservation_capacity', retryAfter: 1 });
}

async function admitReservation(db, input, timings) {
  const queuedAt = performance.now();
  try {
    if (active < 48) active++;
    else {
      if (waiting.length >= (db.reserveAtomic ? 1600 : 1800)) throw reservationBusy();
      await new Promise((resolve, reject) => {
        const grant = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(grant), 1);
          reject(reservationBusy());
        }, db.reserveAtomic ? 11000 : 27000);
        waiting.push(grant);
      });
    }
  } finally {
    if (timings) timings.queueMs = Math.round(performance.now() - queuedAt);
  }
  const started = performance.now();
  try {
    if (db.reserveAtomic) {
      const order = pendingOrder(input, gatewayReference(input.gatewayNumber));
      const { key, fingerprint, siteKeyHash, returnOrigin } = input;
      return await db.reserveAtomic({ key, fingerprint, siteKeyHash, returnOrigin, order }, timings);
    }
    return await createReservation(db, input);
  } finally {
    if (timings) timings.reservationMs = Math.round(performance.now() - started);
    if (waiting.length) waiting.shift()();
    else active--;
  }
}

// Independent reservations must not contend on the ETag of the entire ledger.
// The immutable key records a resumable plan. The order is the commit point:
// no QR or payment is visible until the key and GWP mapping both exist.
async function createReservation(db, input) {
  const { key, fingerprint, id, gatewayNumber, now, siteId, account } = input;
  const site = siteId && await db.get(ROOT + '/sites/' + siteId);
  checkReservationSite(input, site);
  const path = ROOT + '/idempotency/' + key;
  const claim = await db.insert(path, { id, fingerprint, gatewayNumber, createdAt: now, account });
  const plan = claim.value;
  if (plan.fingerprint !== fingerprint || (plan.account && plan.account !== account)) {
    throw problem(409, 'Idempotency key already used with different input');
  }
  const orderPath = ROOT + '/orders/' + plan.id;
  if (!claim.changed) {
    const prior = await db.get(orderPath);
    if (prior) return { order: prior, created: false };
    // Never reconstruct a deleted or legacy order from an incomplete index.
    if (!Number.isSafeInteger(plan.gatewayNumber) || !Number.isSafeInteger(plan.createdAt) ||
        now - plan.createdAt > UNPAID_RETENTION) throw problem(409, 'Order unavailable');
  }
  const scratch = { sites: siteId ? { [siteId]: site } : {} };
  for (let i = 0; i < 32; i++) {
    const candidate = { ...input, id: plan.id, gatewayNumber: (plan.gatewayNumber + i) % GATEWAY_REFERENCE_SPACE, now: plan.createdAt };
    const { state } = reserve(scratch, candidate);
    const order = state.orders[plan.id];
    const mapping = await db.insert(ROOT + '/gatewayOrders/' + order.gatewayReference, plan.id);
    if (mapping.value === plan.id) {
      const saved = await db.insert(orderPath, order);
      return { order: saved.value, created: saved.changed };
    }
    // A rare reference collision. The same plan always probes in the same order.
    delete state.idempotency[key];
  }
  throw problem(503, 'Reservation busy. Retry with the same request ID.');
}

export function paymentStore(settings, db = distributed() ? supabaseStore() : { get, insert, transaction }) {
  return {
    async create(input, timings) {
      const identity = [input.amount, input.reference];
      if (input.customer) identity.push(input.customer);
      if (input.returnUrl) identity.push(input.returnUrl);
      const candidate = {
        ...input, id: randomUUID(), account: settings.account,
        returnOrigin: input.returnUrl ? new URL(input.returnUrl).origin : undefined,
        fingerprint: digest(JSON.stringify(identity)),
        key: digest(input.key), gatewayNumber: randomInt(GATEWAY_REFERENCE_SPACE)
      };
      return admitReservation(db, candidate, timings);
    },
    get(id) { return db.get(ROOT + '/orders/' + id); },
    site(id) { return db.get(ROOT + '/sites/' + id); },
    sites() { return db.get(ROOT + '/sites'); },
    async createSite(site) {
      await db.transaction(ROOT + '/sites/' + site.id, existing => {
        if (existing) throw problem(409, 'Website ID is already in use');
        return site;
      });
      return site;
    },
    async updateSite({ id, operation, keyHash, sealed, revision }) {
      const result = await db.transaction(ROOT + '/sites/' + id, site => {
        if (!site) throw problem(404, 'Website not found');
        if (operation === 'webhook-off') return { ...site, hook: { ...site.hook, enabled: false, revision } };
        if (operation === 'webhook') {
          const value = sealed || site.hook?.sealed;
          if (!value) throw problem(400, 'A signing secret is required');
          return { ...site, hook: { enabled: true, sealed: value, revision } };
        }
        return operation === 'rotate' ? { ...site, keyHash } : { ...site, active: operation === 'enable' };
      });
      return result.value;
    },
    async getByGatewayReference(reference) {
      const id = await db.get(ROOT + '/gatewayOrders/' + reference);
      return id ? this.get(id) : null;
    },
    syncTransaction: db.reserveAtomic ? db.transaction : undefined,
    knownAlerts: db.knownAlerts,
    dueEvents: db.dueEvents,
    async pendingWebhookIds(ids, now) {
      const events = db.outboxEvents ? await db.outboxEvents(ids) :
        await Promise.all(ids.map(async id => [id, await db.get(ROOT + '/outbox/' + id)]));
      return events.filter(([, event]) => event?.attempts === 0 && event.nextAt <= now &&
        !event.deliveredAt && !event.failedAt).map(([id]) => id);
    },
    alerts() { return db.get(ROOT + '/alerts'); },
    orders() { return db.get(ROOT + '/orders'); },
    async fail(id, now = Date.now()) {
      const result = await db.transaction(ROOT + '/orders/' + id, order => {
        if (!order) throw problem(404, 'Order not found');
        if (order.account !== settings.account) throw problem(409, 'Order belongs to a different receiving account');
        if (order.status === 'failed') return;
        if (order.status !== 'pending') throw problem(409, 'Only an unpaid order can be marked failed');
        return { ...order, status: 'failed', failedAt: now };
      });
      return result.value;
    },
    async observe(alert, now = Date.now()) {
      const [result] = await this.observeBatch([{ source: alert.source, eventId: alert.eventId, evidence: alert }], now);
      return result;
    },
    async observeBatch(events, now = Date.now()) {
      const keys = events.map(event => digest(event.source + ':' + event.eventId));
      const result = await db.transaction(ROOT, existing => {
        const state = initialize(existing);
        let changed = false;
        events.forEach((event, index) => {
          const key = keys[index];
          if (state.alerts[key]) return;
          const outcome = event.evidence ? applyAlert(state, event.evidence, settings, now) : { result: 'ignored' };
          const evidence = event.evidence;
          const gatewayReference = state.orders[outcome.orderId]?.gatewayReference;
          const audit = event.source === 'android' ? {
            source: 'android', ...event.diagnostic,
            ...(evidence && {
              amountPaise: evidence.amountPaise, occurredAt: evidence.occurredAt,
              precisionMs: evidence.precisionMs, timeSource: evidence.postTimeOnly ? 'notification' : 'payment',
              ...(evidence.paymentAt && { paymentAt: evidence.paymentAt, paymentPrecisionMs: evidence.paymentPrecisionMs }),
              ...(evidence.postedAt && { postedAt: evidence.postedAt })
            })
          } : {
            source: 'gmail',
            ...(evidence && { amountPaise: evidence.amountPaise, occurredAt: evidence.occurredAt }),
            ...(gatewayReference && { gatewayReference })
          };
          state.alerts[key] = { ...audit, ...outcome, at: now };
          changed = true;
        });
        return changed ? state : undefined;
      }, { observation:true, keys:[
        ...keys.map(key=>['alerts',key]),
        ...events.flatMap(({evidence:a})=>{
          if (!a) return [];
          const gwp = a.paytmReceiptId?.toUpperCase() || a.gatewayReference;
          const keys = gatewayReferencePattern.test(gwp) ? [['gatewayOrders',gwp]] : [];
          if (a.reference) keys.push(['references',digest(a.reference)]);
          if (a.paytmReceiptId) keys.push(['references',digest('paytm-receipt:'+a.paytmReceiptId)]);
          return keys;
        })
      ] });
      return keys.map(key => result.value.alerts[key]);
    },
    async confirm(id, reference, now = Date.now(), verifiedAmount = null) {
      const key = digest(reference);
      const result = await db.transaction(ROOT, existing => {
        const state = initialize(existing);
        const order = state.orders[id];
        if (!order) throw problem(404, 'Order not found');
        if (order.account !== settings.account) throw problem(409, 'Order belongs to a different receiving account');
        if (verifiedAmount !== null && verifiedAmount !== order.payablePaise) {
          throw problem(409, 'The verified amount does not match this order');
        }
        if (order.status === 'succeeded') {
          if (order.confirmedReference && order.confirmedReference !== reference) throw problem(409, 'Order already confirmed');
          if (order.confirmedReference) return;
        }
        if (state.references[key] && state.references[key].id !== id) throw problem(409, 'Transaction reference already matched');
        if (order.observedReference && order.observedReference !== reference) throw problem(409, 'Reference differs from the observed transfer');
        state.references[key] = { id, at: now };
        order.confirmedReference = reference;
        if (order.status !== 'succeeded') complete(state, order, 'dashboard_verified', now, settings);
        return state;
      }, { keys:[['orders',id],['references',key]] });
      return result.value.orders[id];
    },
    async recheckLegacyAndroid(id, now = Date.now()) {
      if (db.reserveAtomic) throw problem(409, 'Legacy Android recheck is disabled on the new ledger');
      const result = await db.transaction(ROOT, existing => {
        const state = initialize(existing);
        const order = state.orders[id];
        if (!order) throw problem(404, 'Order not found');
        if (order.account !== settings.account) throw problem(409, 'Order belongs to a different receiving account');
        if (order.status === 'succeeded') return;
        const evidence = Object.values(state.alerts).some(alert => alert.result === 'detected' && alert.orderId === id);
        if (!settings.autoConfirm || order.status !== 'detected' || order.verification !== 'android_notification' ||
            order.matchUntil !== undefined || !evidence || usedBefore(state, order)) {
          throw problem(409, 'No unambiguous Android match is available for this order');
        }
        complete(state, order, 'android_notification', now, settings);
        return state;
      });
      return result.value.orders[id];
    },
    async maintain(now = Date.now()) {
      if (db.maintain) return db.maintain();
      return db.transaction(ROOT, existing => {
        if (!existing) return;
        const state = initialize(existing);
        let changed = false;
        const remove = (collection, predicate) => {
          for (const [key, value] of Object.entries(collection)) {
            if (!predicate(value)) continue;
            delete collection[key];
            changed = true;
          }
        };
        remove(state.alerts, event => event.at < now - 2 * DAY);
        remove(state.slots, slot => slot.releaseAt <= now); // Legacy QR reservations only
        remove(state.outbox, event => (event.deliveredAt || event.failedAt || Infinity) < now - 30 * DAY);
        const protectedOrders = new Set(Object.values(state.outbox).map(event => event.body.payment.id));
        remove(state.orders, order =>
          (order.status === 'pending' || order.status === 'failed') &&
          Math.max(matchUntil(order), order.failedAt ?? 0) < now - UNPAID_RETENTION &&
          !protectedOrders.has(order.id));
        // A reservation may be between claiming the key and committing its order.
        remove(state.idempotency, request => !state.orders[request.id] &&
          (!request.createdAt || request.createdAt < now - UNPAID_RETENTION));
        // Keep payment and gateway reference records to prevent reuse after order retention.
        return changed ? state : undefined;
      });
    },
    outbox() { return db.get(ROOT + '/outbox'); },
    event(id, update) { return db.transaction(ROOT + '/outbox/' + id, update); }
  };
}

// Amounts can repeat concurrently. Only a GWP reference identifies a checkout.
function matchPayment(state, reference, alert, settings, start, end) {
  if (!gatewayReferencePattern.test(reference)) {
    return { result: 'unmatched', reason: 'gateway_reference_required' };
  }
  const order = state.orders[state.gatewayOrders[reference]];
  if (!order || order.gatewayReference !== reference || order.account !== settings.account ||
      (alert.orderId && alert.orderId !== order.id) || order.payablePaise !== alert.amountPaise ||
      start >= matchUntil(order) || end < order.createdAt) {
    return { result: 'unmatched', reason: 'no_matching_reservation' };
  }
  return { order };
}

function applyAlert(state, alert, settings, now) {
  const start = alert.occurredAt;
  const end = start + (alert.precisionMs || 1) - 1;
  if (!Number.isSafeInteger(start) || start < now - DAY || end > now + 60_000) {
    return { result: 'unmatched', reason: 'outside_24h_or_clock_skew' };
  }
  if (alert.source === 'gmail' && alert.paytmReceiptId) {
    return applyPaytmReceipt(state, alert, settings, now, start, end);
  }
  const match = matchPayment(state, alert.gatewayReference, alert, settings, start, end);
  if (!match.order) return match;
  const { order } = match;
  const closedAt = order.status === 'failed' ? closedEvidenceEnd(order) : null;
  if (order.status === 'failed' && (closedAt === null || start >= closedAt)) {
    return { result: 'unmatched', reason: 'closed_order', orderId: order.id };
  }
  const referenceKey = alert.reference && digest(alert.reference);
  if ((referenceKey && state.references[referenceKey] && state.references[referenceKey].id !== order.id) ||
      (alert.reference && order.observedReference && alert.reference !== order.observedReference) ||
      (alert.reference && order.confirmedReference && alert.reference !== order.confirmedReference)) {
    return { result: 'conflict', reason: 'reference_conflict', orderId: order.id };
  }
  // Rounded times can straddle either end of the reservation.
  if (start < order.createdAt || end >= (closedAt ?? matchUntil(order))) {
    if (order.status === 'succeeded') return { result: 'already_succeeded', orderId: order.id };
    order.reviewReason = 'reservation_boundary';
    return { result: 'ambiguous', reason: 'reservation_boundary', orderId: order.id };
  }
  const androidConfirmed = alert.source === 'android' && settings.autoConfirm;
  const gmailConfirmed = alert.source === 'gmail' && settings.gmailAutoConfirm && alert.reference;
  if (!androidConfirmed && !gmailConfirmed) {
    if (order.status === 'succeeded') return { result: 'already_succeeded', orderId: order.id };
    return { result: 'unmatched', reason: alert.source === 'gmail' && settings.gmailAutoConfirm
      ? 'transaction_reference_required' : 'auto_confirmation_disabled', orderId: order.id };
  }
  if (alert.reference) {
    state.references[referenceKey] = { id: order.id, at: now };
    order.observedReference = alert.reference;
  }
  order.sources = { ...order.sources, [alert.source]: true };
  if (order.status === 'succeeded') return { result: 'already_succeeded', orderId: order.id };
  order.alertTimeSource = alert.postTimeOnly ? 'notification_time' : 'payment_time';
  if (gmailConfirmed) order.confirmedReference = alert.reference;
  const eventId = complete(state, order, alert.source + '_notification', now, settings);
  return { result: 'succeeded', orderId: order.id, eventId };
}

function applyPaytmReceipt(state, alert, settings, now, start, end) {
  if (!settings.gmailAutoConfirm) return { result: 'unmatched', reason: 'gmail_auto_confirm_disabled' };
  const receiptKey = digest('paytm-receipt:' + alert.paytmReceiptId);
  const previous = state.references[receiptKey];
  if (previous) return { result: 'duplicate', orderId: previous.id };

  const match = matchPayment(state, alert.paytmReceiptId.toUpperCase(), alert, settings, start, end);
  if (!match.order) return match;
  const { order } = match;
  const closedAt = order.status === 'failed' ? closedEvidenceEnd(order) : null;
  if (order.status === 'failed' && (closedAt === null || start >= closedAt)) {
    return { result: 'unmatched', reason: 'closed_order', orderId: order.id };
  }
  if (order.status === 'succeeded') {
    state.references[receiptKey] = { id: order.id, at: now };
    return { result: 'already_succeeded', orderId: order.id };
  }
  if (end >= (closedAt ?? matchUntil(order))) return { result: 'ambiguous', reason: 'reservation_boundary', orderId: order.id };

  state.references[receiptKey] = { id: order.id, at: now };
  order.sources = { ...order.sources, gmail: true };
  order.alertTimeSource = 'payment_time';
  const eventId = complete(state, order, 'gmail_notification', now, settings);
  return { result: 'succeeded', orderId: order.id, eventId };
}

function complete(state, order, verification, now, settings) {
  order.succeededAt = now;
  order.status = 'succeeded';
  order.verification = verification;
  delete order.reviewReason;
  const site = order.siteId && state.sites[order.siteId];
  const siteDelivery = order.source === 'storefront' && site?.active && site.hook?.enabled;
  const shopOrder = !site?.hook && /^GS:ORDNUM\d{20}:[\w-]+:\d{5,15}$/.test(order.reference) && (
    order.source === 'garena-shop' ||
    (order.source === 'storefront' && site?.active &&
      settings.shopWebhook?.origins.has(site.origin)));
  const shopDelivery = shopOrder && settings.shopWebhook;
  if (!siteDelivery && !shopDelivery && (!settings.webhookUrl || order.source === 'garena-shop' || order.siteId)) return null;
  const type = 'payment.succeeded';
  const id = digest(order.id + ':' + type);
  state.outbox[id] = {
    createdAt: now, attempts: 0, nextAt: now,
    ...(siteDelivery && { destination: 'site', siteId: site.id }),
    ...(shopDelivery && { destination: 'shop' }),
    body: { id, type, createdAt: now, ...(site && { siteId: site.id }), payment: view(order, now) }
  };
  return id;
}
