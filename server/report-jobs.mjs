import { send } from '@vercel/queue';
import { distributed } from './storage.mjs';

export async function scheduleExports(publish = send) {
  if (!process.env.GOOGLE_SHEETS_FILE_ID?.trim()) return;
  await publish('daily-reports', { kind:'sheets' }, { retentionSeconds:86400 });
}

export async function runReport(message, publish = send) {
  // Acknowledge obsolete queue deliveries without contacting another service.
  if (message?.kind !== 'sheets' || !distributed()) return;
  try {
    const { syncOrders } = await import('./sheet-orders.mjs');
    const report = await syncOrders();
    if (report.busy) throw Error('Job busy');
    if (report.pending) await publish('daily-reports', { kind:'sheets' }, { delaySeconds:6, retentionSeconds:86400 });
    console.info('Daily report', report);
  } catch {
    // No credentials, customer rows or provider response bodies in queue errors.
    throw Error('Daily report unavailable');
  }
}
