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

// Retire only the isolated capacity fixture. No customer ledger path is writable here.
if (process.env.VERCEL_ENV==='production' && Date.now()<1798268223000) {
  const {request}=await import('../server/database.mjs');
  const test=await request('burst26',{readTag:true});
  const items=Object.values(test.value || {});
  if (items.length && test.etag && items.every(row=>row.account==='test' && /^burst26-\d+$/.test(row.reference))) {
    const result=await request('burst26',{method:'PUT',etag:test.etag,data:null});
    console.log('Retired test copies',items.length,!result.conflict && (await request('burst26')).value===null);
  }
}
