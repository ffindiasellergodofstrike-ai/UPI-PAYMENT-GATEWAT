import { QueueClient } from '@vercel/queue';
import { settings } from '../server/config.mjs';
import { paymentStore } from '../server/payments.mjs';
import { sendQueuedEvent } from '../server/webhooks.mjs';

const queue = new QueueClient();
export default queue.handleNodeCallback(async ({ id }) => {
  if (process.env.GATEWAY_V2_ENABLED !== 'true' || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return;
  const config = settings();
  await sendQueuedEvent(paymentStore(config), config, id);
}, { retry: error => Number.isSafeInteger(error?.retryAfter) ? { afterSeconds: error.retryAfter } : undefined });
