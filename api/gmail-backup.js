import { allowTraffic } from '../server/storage.mjs';
import { distributed, heartbeat, defer } from '../server/storage.mjs';
import { QueueClient } from '@vercel/queue';
import { settings } from '../server/config.mjs';
import { paymentStore } from '../server/payments.mjs';
import { syncMailbox } from '../server/backups.mjs';
import { sendEvent } from '../server/webhooks.mjs';

const queue = new QueueClient();
export default queue.handleNodeCallback(async ({ kind, id }) => {
  await allowTraffic();
  // Old delayed jobs may still be in flight during rollout.
  if (kind !== 'mailbox' && !/^[a-f0-9-]{36}$/.test(id)) return;
  if (process.env.GATEWAY_V2_ENABLED !== 'true' || process.env.GMAIL_AUTO_CONFIRM !== 'true') return;
  const config = settings();
  const store = paymentStore(config);
  const report = await syncMailbox(store, ids => Promise.all(ids.map(event => sendEvent(store, config, event))));
  if (distributed() && report) defer(heartbeat('gmail',report));
});
