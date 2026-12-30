import { send } from '@vercel/queue';
import { distributed } from './storage.mjs';

export async function scheduleExports(publish = send) {
  if (!process.env.GOOGLE_SHEETS_FILE_ID?.trim()) return;
  await Promise.all(['sheets', 'handoff'].map(kind =>
    publish('daily-reports', { kind }, { retentionSeconds:86400 })));
}

export async function runReport(message, publish = send) {
  // Acknowledge obsolete queue deliveries without contacting another service.
  const kind = message?.kind;
  if (!['sheets', 'handoff'].includes(kind) || !distributed()) return;
  try {
    const { syncOrders, syncDueOrders } = await import('./sheet-orders.mjs');
    const report = kind === 'handoff' ? await syncDueOrders() : await syncOrders();
    if (report.busy) throw Error('Job busy');
    if (report.pending) await publish('daily-reports', { kind }, { delaySeconds:6, retentionSeconds:86400 });
    console.info('Sheet report', kind, report);
  } catch {
    // No credentials, customer rows or provider response bodies in queue errors.
    throw Error('Daily report unavailable');
  }
}
