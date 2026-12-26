import { distributed, storageHealth } from '../server/storage.mjs';

// Preview builds use mocks only. Production probes write a single health marker
// in each RTDB. Never print response bodies, account IDs, credentials or URLs.
if (process.env.VERCEL_ENV === 'production') {
  if (!distributed()) throw Error('Production requires Supabase');
  const {rpc,flush}=await import('../server/storage.mjs');
  if (!(await rpc('health')).ready) {
    const freeze=(await rpc('read',[['migration','freeze']]))[0]?.[3];
    if (!freeze?.at || Date.now()<freeze.at || Date.now()-freeze.at>600000) throw Error('Freeze required');
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,freeze.at+70000-Date.now())));
    const {execFileSync}=await import('node:child_process');
    execFileSync(process.execPath,['scripts/migrate-ledger.mjs','--writers-stopped'],{stdio:'inherit'});
    for(let i=0;i<10;i++) {
      const rows=await rpc('dirty');
      if (!rows.length) break;
      console.log('Mirrors',JSON.stringify(await flush(rows)));
    }
  }
  const report = await storageHealth();
  console.log('Gateway storage checks', JSON.stringify(report));
  if (!report.supabase || !report.distinct || (distributed() && !report.migrated)) {
    throw Error('Storage checks failed. Keep the previous deployment serving traffic.');
  }
}
