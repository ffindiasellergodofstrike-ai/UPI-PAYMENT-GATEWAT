import { send } from '@vercel/queue';
import { pollGmail } from './gmail.mjs';
import { sendEvent } from './webhooks.mjs';

export async function scheduleBackups(order, publish = send, now = Date.now()) {
  const stages = { first: order.createdAt + 180_000, final: order.expiresAt - 2000 };
  const results = await Promise.allSettled(Object.entries(stages).map(([stage, at]) =>
    publish('gmail-backups', { id: order.id, stage }, {
      delaySeconds: Math.max(0, Math.ceil((at - now) / 1000)),
      retentionSeconds: 600, idempotencyKey: order.id + '-' + stage
    })));
  if (results.some(result => result.status === 'rejected')) {
    console.error('Backup scheduling incomplete. Status requests can claim due checks.');
  }
}

export async function runBackup(store, settings, id, stage, now = Date.now(), scan = pollGmail, deliver = sendEvent) {
  if (!settings.gmailAutoConfirm || !['first', 'final'].includes(stage)) return;
  const order = await store.claimBackup(id, stage, now);
  if (!order) return;
  const result = await scan(store, now, undefined,
    ids => Promise.all(ids.map(eventId => deliver(store, settings, eventId))), order);
  console.info('Gmail backup completed', { stage, observed: result.observed });
}
