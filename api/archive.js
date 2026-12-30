import { requireBearer } from '../server/config.mjs';
import { distributed } from '../server/storage.mjs';
import { scheduleExports } from '../server/report-jobs.mjs';

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();
  try { requireBearer(req, 'CRON_SECRET'); }
  catch { return res.status(401).end(); }
  try {
    if (!distributed()) throw Error('Wrong ledger');
    await scheduleExports();
    return res.status(200).json({ ok: true });
  } catch {
    console.error('Report scheduling failed');
    return res.status(503).json({ ok: false });
  }
}
