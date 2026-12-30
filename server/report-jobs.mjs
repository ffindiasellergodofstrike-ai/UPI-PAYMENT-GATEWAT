import { send } from '@vercel/queue';
import { distributed } from './storage.mjs';
import { archive } from './archive.mjs';

const jobs = {
  telegram: archive,
  sheets: async () => (await import('./sheet-orders.mjs')).syncOrders()
};

export async function scheduleExports(publish = send) {
  const kinds = process.env.GOOGLE_SHEETS_FILE_ID?.trim() ? ['telegram', 'sheets'] : ['telegram'];
  await Promise.all(kinds.map(kind => publish('daily-reports', { kind }, { retentionSeconds: 86400 })));
}

export async function runReport({ kind }, publish = send) {
  if (!distributed() || !Object.hasOwn(jobs, kind)) return;
  try {
    const report = await jobs[kind]();
    if (report.busy) throw Error('Job busy');
    if (report.pending) await publish('daily-reports', { kind }, { delaySeconds: 6, retentionSeconds: 86400 });
    console.info('Daily report', kind, report);
  } catch {
    // No credentials, customer rows or provider response bodies in queue errors.
    throw Error('Daily report unavailable');
  }
}
