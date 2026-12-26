import { distributed, storageHealth } from '../server/storage.mjs';

// Preview builds use mocks only. Production probes write a single health marker
// in each RTDB. Never print response bodies, account IDs, credentials or URLs.
if (process.env.VERCEL_ENV === 'production') {
  const report = await storageHealth();
  const {get}=await import('../server/database.mjs');
  const state=await get('checkoutV2') || {};
  console.log('Ledger inventory',JSON.stringify(Object.fromEntries(['orders','sites','outbox','alerts','gatewayOrders','idempotency'].map(k=>[k,Object.keys(state[k]||{}).length]))), 'activePending',Object.values(state.orders||{}).filter(o=>o.status==='pending' && o.expiresAt>Date.now()).length);
  console.log('Gateway storage checks', JSON.stringify(report));
  if (!report.supabase || !report.distinct || (distributed() && !report.migrated)) {
    throw Error('Storage checks failed. Keep the previous deployment serving traffic.');
  }
}
