import { randomUUID } from 'node:crypto';
import { send } from '@vercel/queue';
import { transaction } from './database.mjs';
import { pollGmail } from './gmail.mjs';
import { digest } from './payments.mjs';

const SLOT = 180000;
const scheduled = new Map();

export function enqueueSync(key, delaySeconds = 0, publish = send) {
  return publish('gmail-backups', { kind: 'mailbox' }, {
    delaySeconds, retentionSeconds: 86400, idempotencyKey: 'gmail-' + key
  });
}

// All orders in the same three-minute window share jobs. Cache only
// successful or in-flight scheduling. Queue keys deduplicate across instances.
export async function scheduleBackups(order, publish = send, now = Date.now()) {
  for (const at of scheduled.keys()) if (at <= now) scheduled.delete(at);
  const tasks = [];
  const end = (Math.floor(order.expiresAt / SLOT) + 1) * SLOT;
  for (let at = (Math.floor(now / SLOT) + 1) * SLOT; at <= end; at += SLOT) {
    if (!scheduled.has(at)) {
      const job = enqueueSync('recovery-' + at, Math.ceil((at - now) / 1000), publish)
        .catch(error => { scheduled.delete(at); throw error; });
      scheduled.set(at, job);
    }
    tasks.push(scheduled.get(at));
  }
  await Promise.all(tasks);
}

// Keep sync metadata outside checkoutV2 so lease changes never invalidate a
// payment transaction. A crashed worker loses its lease after the function limit.
export async function syncMailbox(store, onVerified, {
  write = store.syncTransaction ?? transaction, publish = send, clock = Date.now, fetcher = fetch
} = {}) {
  const path = 'gmailSync/' + digest(JSON.stringify([
    process.env.GMAIL_MAILBOX, process.env.GMAIL_ALERT_LABEL_ID, process.env.GMAIL_ALERT_SENDERS
  ]));
  const owner = randomUUID();
  const claim = await write(path, state => {
    if (state?.until > clock()) return;
    return { ...state, owner, until: clock() + 70000 };
  });
  const later = seconds => enqueueSync('resume-' + Math.ceil((clock() + seconds * 1000) / 5000), seconds, publish);
  if (!claim.changed) {
    await later(6);
    return;
  }

  const update = fn => write(path, state => {
    if (state?.owner !== owner) throw new Error('Gmail worker lease lost');
    return fn(state);
  });
  let delay = 1;
  try {
    const sync = {
      cursor: claim.value.cursor || {},
      save: cursor => update(state => ({ ...state, cursor })),
      async reserve(count) {
        // Leave headroom for listing, watch renewal and history calls.
        const result = await update(state => {
          const recent = (state.reads || []).filter(item => item.time > clock() - 60000);
          if (recent.reduce((n, item) => n + item.count, 0) + count > 80) return;
          return { ...state, reads: [...recent, { time: clock(), count }] };
        });
        if (!result.changed) {
          delay = Math.max(1, Math.ceil((result.value.reads[0].time + 60000 - clock()) / 1000));
        }
        return result.changed;
      }
    };
    const result = await pollGmail(store, clock(), fetcher, onVerified, undefined, sync);
    if (result.scanLimited) await later(delay);
    return result;
  } catch (error) {
    // A throttled worker must not retry the whole mailbox in a tight loop.
    if (error.gmailStatus !== 429) throw error;
    console.warn('Gmail rate limited, deferring mailbox sync');
    await later(65);
  } finally {
    await update(({ owner, until, ...state }) => ({ ...state, releasedAt: clock() }));
  }
}
