import { distributed, storageHealth } from '../server/storage.mjs';

// Preview builds use mocks only. Production probes write a single health marker
// in each RTDB. Never print response bodies, account IDs, credentials or URLs.
if (process.env.VERCEL_ENV === 'production') {
  const report = await storageHealth();
  console.log('Gateway storage checks', JSON.stringify(report));
  if (!report.supabase || !report.distinct || (distributed() && !report.migrated)) {
    throw Error('Storage checks failed. Keep the previous deployment serving traffic.');
  }
}
