import { randomUUID } from 'node:crypto';
import { rpc, supabaseStore } from './storage.mjs';

const DAY = 86_400_000;
const IST = 19_800_000;
const midnight = now => Math.floor((now + IST) / DAY) * DAY - IST;

// A separate durable cursor for each destination. Jobs only write their own
// bookkeeping row, never orders, references, notification evidence or projections.
export async function dailyExport(destination, write, {
  clock = Date.now, read = rpc, transact = supabaseStore().transaction
} = {}) {
  const path = 'checkoutV2/slots/export-' + destination;
  const owner = randomUUID();
  const now = clock();
  const cutoff = midnight(now);
  const claim = await transact(path, state => {
    if (state?.until > now || state?.completed >= cutoff) return;
    return { ...state, cutoff: state?.cutoff ?? cutoff, owner, until: now + 90_000 };
  });
  if (!claim.changed) return { busy: claim.value?.until > now, count: 0 };
  const { completed = 0, cutoff: end, after = '' } = claim.value;
  try {
    let cursor = after;
    let more = true;
    const orders = [];
    // Bound each invocation, including the first full history export. The source
    // is ordered by immutable UUID. Status changes are picked up on later sweeps.
    for (let page = 0; page < 10 && more; page++) {
      const rows = await read('page', { bucket: 'orders', after: cursor });
      if (!Array.isArray(rows)) throw Error('Invalid export page');
      for (const [bucket, id, , order] of rows) {
        if (bucket !== 'orders' || !id || id !== order?.id || !Number.isSafeInteger(order.createdAt)) {
          throw Error('Invalid export record');
        }
        if (order.createdAt >= end || order.createdAt > now - 600_000) continue;
        const changed = Math.max(order.createdAt, order.succeededAt || 0, order.failedAt || 0, order.reportUpdatedAt || 0);
        if (changed >= completed) orders.push(order);
      }
      more = rows.length === 250;
      if (more && cursor === rows.at(-1)[1]) throw Error('Export page repeated');
      if (rows.length) cursor = rows.at(-1)[1];
      if (clock() - now > 10000) break;
    }
    if (orders.length) await write(orders, end);
    const saved = await transact(path, state => {
      if (state?.owner !== owner) return;
      return more ? { completed, cutoff: end, after: cursor } : { completed: end };
    });
    if (!saved.changed) throw Error('Export lease lost');
    return { count: orders.length, pending: more || end < cutoff };
  } catch (error) {
    await transact(path, state => {
      if (state?.owner === owner) return { completed, cutoff: end, after };
    });
    throw error;
  }
}
