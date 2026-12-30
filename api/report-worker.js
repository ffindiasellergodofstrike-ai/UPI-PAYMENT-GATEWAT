import { QueueClient } from '@vercel/queue';
import { runReport } from '../server/report-jobs.mjs';

const queue = new QueueClient();
export default queue.handleNodeCallback(message => runReport(message), {
  retry: (_error, { deliveryCount }) => ({ afterSeconds: Math.min(1800, 60 * 2 ** deliveryCount) })
});
