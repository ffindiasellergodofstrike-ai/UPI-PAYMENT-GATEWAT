import { createHash, randomInt, randomUUID } from 'node:crypto';
import { get, transaction } from './database.mjs';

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
  if (result < 100 || result > 9_999_999) throw problem(400, 'Amount must be between ₹1.00 and ₹99,999.99');
  return result;
}

function matchUntil(order) {
  return order.matchUntil ?? order.expiresAt;
}

function reservationEnd(order) {
  // Allocation and alert matching close the same window when an amount is released.
  const expiry = matchUntil(order);
  return order.status === 'succeeded' && order.succeededAt != null && order.verification !== 'gmail_notification'
    ? Math.min(expiry, order.succeededAt)
    : expiry;
}

function closedEvidenceEnd(order) {
  if (!order.gatewayReference || !Number.isSafeInteger(order.failedAt)) return null;
  return Math.min(matchUntil(order), order.failedAt);
}

function releaseAt(state, slot) {
  const order = state.orders[slot.id];
  if (!order) return slot.releaseAt;
  // Allocation can finish before the payment-evidence window. Keep the original
  // window intact so a delayed receipt still belongs to its original reference.
  if (order.gatewayReference) {
    if (order.status === 'succeeded' && Number.isSafeInteger(order.succeededAt)) return Math.min(matchUntil(order), order.succeededAt);
    if (order.status === 'failed') return closedEvidenceEnd(order) ?? reservationEnd(order);
  }
  return reservationEnd(order);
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

export function reserve(state, input) {
  state = initialize(state);
  const site = input.siteId && state.sites[input.siteId];
  if (input.siteId && (!site?.active || (input.siteKeyHash && site.keyHash !== input.siteKeyHash))) {
    throw problem(401, 'Website is unavailable or its key changed');
  }
  const previous = state.idempotency[input.key];
  if (previous) {
    if (previous.fingerprint !== input.fingerprint) throw problem(409, 'Idempotency key already used with different input');
    return { state, id: previous.id, created: false };
  }
  const base = Math.floor(input.amount / 100) * 100;
  const minimumOffset = Math.max(1, input.amount - base);
  let payable;
  for (let i = 0; i <= 99 - minimumOffset; i++) {
    const offset = minimumOffset + (input.start + i) % (100 - minimumOffset);
    const amount = base + offset;
    const slot = state.slots[amount];
    if (slot && releaseAt(state, slot) > input.now) continue;
    payable = amount;
    break;
  }
  if (!payable) throw problem(409, 'All amounts for this rupee value are reserved. Try again later.');
  const referenceRequired = Object.values(state.orders).some(order =>
    order.account === input.account && order.payablePaise === payable);
  const expiresAt = input.now + CHECKOUT_WINDOW;
  let gatewayReference;
  if (input.gatewayNumber !== undefined) {
    let number = input.gatewayNumber;
    do {
      gatewayReference = 'GWP' + String(number).padStart(14, '0');
      number = (number + 1) % GATEWAY_REFERENCE_SPACE;
    } while (state.gatewayOrders[gatewayReference]);
    state.gatewayOrders[gatewayReference] = input.id;
  }
  state.orders[input.id] = {
    id: input.id, reference: input.reference, requestedPaise: input.amount, payablePaise: payable,
    createdAt: input.now, expiresAt, matchUntil: expiresAt,
    status: 'pending', account: input.account, source: input.source ?? 'api',
    ...(gatewayReference && { gatewayReference }),
    ...(referenceRequired && { referenceRequired: true }),
    ...(site && { siteId: site.id, siteName: site.name }),
    ...(input.returnUrl && { returnUrl: input.returnUrl }),
    ...(input.customer && { customer: input.customer })
  };
  state.slots[payable] = { id: input.id, releaseAt: expiresAt };
  state.idempotency[input.key] = { id: input.id, fingerprint: input.fingerprint };
  return { state, id: input.id, created: true };
}

export function paymentStore(settings, db = { get, transaction }) {
  return {
    async create(input) {
      const identity = [input.amount, input.reference];
      if (input.customer) identity.push(input.customer);
      if (input.returnUrl) identity.push(input.returnUrl);
      const candidate = {
        ...input, id: randomUUID(), account: settings.account,
        fingerprint: digest(JSON.stringify(identity)),
        key: digest(input.key), start: randomInt(99), gatewayNumber: randomInt(GATEWAY_REFERENCE_SPACE)
      };
      const result = await db.transaction(ROOT, state => {
        const next = reserve(state, candidate);
        return next.created ? next.state : undefined;
      });
      const orderId = result.value.idempotency[candidate.key].id;
      return { order: result.value.orders[orderId], created: result.changed };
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
    async updateSite({ id, operation, keyHash }) {
      const result = await db.transaction(ROOT + '/sites/' + id, site => {
        if (!site) throw problem(404, 'Website not found');
        return operation === 'rotate' ? { ...site, keyHash } : { ...site, active: operation === 'enable' };
      });
      return result.value;
    },
    async getByGatewayReference(reference) {
      const id = await db.get(ROOT + '/gatewayOrders/' + reference);
      return id ? this.get(id) : null;
    },
    snapshot() { return db.get(ROOT); },
    alerts() { return db.get(ROOT + '/alerts'); },
    orders() { return db.get(ROOT + '/orders'); },
    async fail(id, now = Date.now()) {
      const result = await db.transaction(ROOT, existing => {
        const state = initialize(existing);
        const order = state.orders[id];
        if (!order) throw problem(404, 'Order not found');
        if (order.account !== settings.account) throw problem(409, 'Order belongs to a different receiving account');
        if (order.status === 'failed') return;
        if (order.status !== 'pending') throw problem(409, 'Only an unpaid order can be marked failed');
        order.status = 'failed';
        order.failedAt = now;
        return state;
      });
      return result.value.orders[id];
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
      });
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
      });
      return result.value.orders[id];
    },
    async recheckLegacyAndroid(id, now = Date.now()) {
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
        remove(state.slots, slot => releaseAt(state, slot) <= now);
        remove(state.outbox, event => (event.deliveredAt || event.failedAt || Infinity) < now - 30 * DAY);
        const protectedOrders = new Set(Object.values(state.outbox).map(event => event.body.payment.id));
        remove(state.orders, order =>
          (order.status === 'pending' || order.status === 'failed') &&
          Math.max(matchUntil(order), order.failedAt ?? 0) < now - UNPAID_RETENTION &&
          !protectedOrders.has(order.id));
        remove(state.idempotency, request => !state.orders[request.id]);
        // Keep payment and gateway reference records to prevent reuse after order retention.
        return changed ? state : undefined;
      });
    },
    outbox() { return db.get(ROOT + '/outbox'); },
    event(id, update) { return db.transaction(ROOT + '/outbox/' + id, update); }
  };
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
  const candidates = Object.values(state.orders).filter(order =>
    order.account === settings.account && order.payablePaise === alert.amountPaise &&
    start < matchUntil(order) && end >= order.createdAt && (!alert.orderId || order.id === alert.orderId) &&
    (!alert.gatewayReference || order.gatewayReference === alert.gatewayReference)
  );
  if (candidates.length !== 1) return candidates.length
    ? { result: 'ambiguous', reason: 'multiple_reservations' }
    : { result: 'unmatched', reason: 'no_matching_reservation' };
  const [order] = candidates;
  if (order.referenceRequired && !alert.orderId && !alert.gatewayReference) {
    return { result: 'unmatched', reason: 'gateway_reference_required_after_reuse', orderId: order.id };
  }
  const closedAt = order.status === 'failed' ? closedEvidenceEnd(order) : null;
  if (order.status === 'failed' && (order.gatewayReference || alert.source === 'gmail') &&
      (closedAt === null || start >= closedAt || (!alert.orderId && !alert.gatewayReference))) {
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
  if (alert.source === 'gmail' && !alert.orderId && !alert.gatewayReference && alert.postTimeOnly && usedBefore(state, order)) {
    return { result: 'ambiguous', reason: 'reused_amount', orderId: order.id };
  }
  if (alert.source === 'android' && order.status !== 'succeeded' && alert.postTimeOnly && !alert.orderId && !alert.gatewayReference &&
      Object.values(state.orders).some(previous => previous.account === order.account && previous.payablePaise === alert.amountPaise &&
        previous.createdAt < order.createdAt && previous.verification === 'gmail_notification' && previous.succeededAt >= now - DAY)) {
    return { result: 'unmatched', reason: 'payment_time_required_after_email_confirmation', orderId: order.id };
  }
  const androidConfirmed = alert.source === 'android' && settings.autoConfirm;
  const gmailConfirmed = alert.source === 'gmail' && settings.gmailAutoConfirm && (alert.orderId || alert.gatewayReference) && alert.reference;
  if (!androidConfirmed && !gmailConfirmed) {
    if (order.status === 'succeeded') return { result: 'already_succeeded', orderId: order.id };
    return { result: 'unmatched', reason: alert.source === 'gmail' && settings.gmailAutoConfirm
      ? 'gateway_reference_required' : 'auto_confirmation_disabled', orderId: order.id };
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

  let candidates;
  const matches = order => order && order.account === settings.account && order.payablePaise === alert.amountPaise &&
    start < matchUntil(order) && end >= order.createdAt;
  if (/^mob[a-z0-9]{10,40}$/.test(alert.paytmReceiptId)) {
    // Older links lack a gateway reference. Count all overlapping reservations before falling back to amount.
    candidates = Object.values(state.orders).filter(matches);
    if (candidates.length === 1 && candidates[0].gatewayReference) {
      return { result: 'unmatched', reason: 'gateway_reference_required' };
    }
  } else {
    const order = state.orders[state.gatewayOrders[alert.paytmReceiptId.toUpperCase()]];
    candidates = matches(order) ? [order] : [];
  }
  if (candidates.length !== 1) return candidates.length
    ? { result: 'ambiguous', reason: 'multiple_reservations' }
    : { result: 'unmatched', reason: 'no_matching_reservation' };

  const [order] = candidates;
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
  const storefrontOrigin = order.source === 'storefront' && state.sites[order.siteId]?.origin;
  const shopReference = /^GS:ORDNUM\d{20}:[\w-]+:\d{5,15}$/.test(order.reference);
  const codashopDelivery = shopReference && settings.codashopWebhook?.origins.has(storefrontOrigin);
  const shopDelivery = shopReference && settings.shopWebhook &&
    (order.source === 'garena-shop' || settings.shopWebhook.origins.has(storefrontOrigin));
  if (!codashopDelivery && !shopDelivery && (!settings.webhookUrl || order.source === 'garena-shop' || order.siteId)) return null;
  const type = 'payment.succeeded';
  const id = digest(order.id + ':' + type);
  state.outbox[id] = {
    createdAt: now, attempts: 0, nextAt: now,
    ...(codashopDelivery ? { destination: 'codashop' } : shopDelivery ? { destination: 'shop' } : {}),
    body: { id, type, createdAt: now, payment: view(order, now) }
  };
  return id;
}
