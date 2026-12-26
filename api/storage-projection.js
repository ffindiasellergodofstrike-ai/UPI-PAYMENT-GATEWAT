import { QueueClient } from '@vercel/queue';
import { distributed, supabaseStore } from '../server/storage.mjs';

const queue = new QueueClient();
export default queue.handleNodeCallback(async message => {
  if (message?.kind !== 'dirty' || !distributed() || process.env.GATEWAY_V2_ENABLED !== 'true') return;
  const result = await supabaseStore().runProjectionWorker();
  if (result.pending) throw new Error(result.deferred ? 'Firebase projection deferred' : 'Projection work pending');
}, {
  retry: (error, { deliveryCount }) => ({
    afterSeconds: error?.message === 'Projection work pending' ? 5 : Math.min(300, 5 * 2 ** deliveryCount)
  })
});
