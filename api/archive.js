import { requireBearer } from '../server/config.mjs';
import { distributed } from '../server/storage.mjs';
import { archive } from '../server/archive.mjs';

export default async function handler(req,res) {
  res.setHeader('cache-control','no-store');
  if (req.method!=='GET') return res.status(405).end();
  try { requireBearer(req,'CRON_SECRET'); }
  catch { return res.status(401).end(); }
  try {
    if (!distributed()) throw Error('Wrong ledger');
    const report=await archive();
    if (report.configured===false) console.warn('Archive paused: Telegram configuration missing');
    else console.info('Daily archive',report);
    return res.status(200).json(report);
  } catch {
    // Never log customer records, bot URLs, or Telegram response bodies.
    console.error('Daily archive interrupted. Check the archive job before retrying.');
    return res.status(503).json({ok:false});
  }
}
