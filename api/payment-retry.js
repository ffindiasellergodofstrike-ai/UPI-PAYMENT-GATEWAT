import { allowTraffic } from '../server/storage.mjs';
import { QueueClient } from '@vercel/queue';
import { settings } from '../server/config.mjs';
import { paymentStore } from '../server/payments.mjs';
import { sendEvent } from '../server/webhooks.mjs';

const queue = new QueueClient();
export default queue.handleNodeCallback(async ({ id }) => {
  await allowTraffic();
  if (process.env.GATEWAY_V2_ENABLED !== 'true' || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return;
  const config = settings();
  await sendEvent(paymentStore(config), config, id);
});
