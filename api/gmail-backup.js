import { QueueClient } from '@vercel/queue';
import { settings } from '../server/config.mjs';
import { paymentStore } from '../server/payments.mjs';
import { runBackup } from '../server/backups.mjs';

const queue = new QueueClient();
export default queue.handleNodeCallback(async ({ id, stage }) => {
  if (process.env.GATEWAY_V2_ENABLED !== 'true' || !/^[a-f0-9-]{36}$/.test(id)) return;
  const config = settings();
  await runBackup(paymentStore(config), config, id, stage);
});
