// Offline only. Freeze ALL writers, including workers, before copying.
// Keep the original Firebase ledger untouched. A partial copy can be resumed.
import { isDeepStrictEqual } from 'node:util';
import { get } from '../server/database.mjs';
import { rpc, storageHealth } from '../server/storage.mjs';

export async function copyRecords(state, call = rpc) {
  const rows=[];
  for (const bucket of ['orders','sites','references','idempotency','gatewayOrders','outbox','alerts','slots','gmailSync']) {
    for (const [id,v] of Object.entries(state[bucket] || {})) rows.push([bucket,id,0,v]);
  }
  for (let i=0;i<rows.length;i+=100) {
    const batch=rows.slice(i,i+100);
    const existing=await call('read',batch.map(row=>row.slice(0,2)));
    const map=new Map(existing.map(([b,k,,v])=>[b+'/'+k,v]));
    const missing=batch.filter(([b,k,,v])=>{
      if (!map.has(b+'/'+k)) return true;
      if (!isDeepStrictEqual(map.get(b+'/'+k),v)) throw Error('Migration conflict. Do not switch.');
      return false;
    });
    if (missing.length && await call('commit',missing)===false) throw Error('Migration race. Do not switch.');
  }
  return rows.length;
}

if (process.argv[1]?.endsWith('/migrate-ledger.mjs')) {
  if (process.argv[2]!=='--writers-stopped') throw Error('Requires --writers-stopped after freezing all writers.');
  const health=await storageHealth();
  if (!health.distinct || !health.supabase || health.migrated) throw Error('Storage unavailable or already migrated');
  const source=async()=>({...await get('checkoutV2'),gmailSync:await get('gmailSync') || {}});
  const snapshot=await source();
  if (Object.keys(snapshot.orders||{}).length<358 || Object.values(snapshot.orders).some(o=>o.status==='pending' && o.expiresAt>Date.now())) throw Error('Check ledger inventory');
  const total=await copyRecords(snapshot);
  if (!isDeepStrictEqual(snapshot,await source())) throw Error('Source changed during copy. Do not switch.');
  for (const bucket of ['orders','sites','references','idempotency','gatewayOrders','outbox','alerts','slots','gmailSync']) {
    let after='',count=0;
    for (;;) {
      const rows=await rpc('page',{bucket,after});
      for (const [,k,,v] of rows) {
        if (!isDeepStrictEqual(snapshot[bucket]?.[k],v)) throw Error('Copy verification failed');
        count++;
      }
      if (rows.length<250) break;
      after=rows.at(-1)[1];
    }
    if (count!==Object.keys(snapshot[bucket] || {}).length) throw Error('Copy count mismatch');
  }
  if (await rpc('commit',[['migration','ready',0,{total,at:Date.now()}]])===false) throw Error('Concurrent migration');
  console.log('Verified records',total);
}
