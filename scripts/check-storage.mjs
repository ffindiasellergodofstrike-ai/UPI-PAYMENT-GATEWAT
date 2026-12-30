import { distributed, storageHealth } from '../server/storage.mjs';

// Preview builds use mocks only. Production probes write a single health marker
// in each RTDB. Never print response bodies, account IDs, credentials or URLs.
if (process.env.VERCEL_ENV === 'production') {
  if (process.env.PAYTM_QR_FIELDS?.trim()) {
    const { settings } = await import('../server/config.mjs');
    settings(); // Block deployment on a mismatched receiving account before serving orders.
    console.log('Paytm QR fields match the configured receiving account');
  }
  const report = await storageHealth();
  console.log('Gateway storage checks', JSON.stringify(report));
  if (!report.supabase || !report.distinct || !distributed() || !report.migrated) {
    throw Error('Storage checks failed. Keep the previous deployment serving traffic.');
  }
}

// Exercise the same indexed lookup used by merchants without logging any order data.
if (process.env.VERCEL_ENV === 'production') {
  const {rpc}=await import('../server/storage.mjs');
  const {paymentStore}=await import('../server/payments.mjs');
  if (!(await rpc('reserve',{check:true})).ready) throw Error('Apply the atomic reservation migration before deploying.');
  const checks=await rpc('reserveBatch',[{check:true},{check:true}]);
  if (checks.length!==2 || !checks.every(item=>item.ready)) throw Error('Apply batch reservation migration.');
  if (process.env.GOOGLE_SHEETS_FILE_ID?.trim() || process.env.GATEWAY_BOT_READ_KEY?.trim()) {
    if (await rpc('sheets', { op: 'check' }) !== true ||
        !Array.isArray(await rpc('botOrders', { createdAt: 0, id: '', limit: 1 }))) {
      throw Error('Apply the sheet handoff and bot order migration before deploying.');
    }
  }
  const entries=await rpc('page',{bucket:'orders'});
  const sample=entries.find(([,,,order])=>order.gatewayReference);
  if (sample) {
    const [,id,,{gatewayReference:reference}]=sample;
    const order=await paymentStore({}).getByGatewayReference(reference);
    if (!order || order.id!==id || order.gatewayReference!==reference) throw Error('Order lookup mismatch');
    console.log('Gateway indexed lookup verified');
  }
  await import('./check-webhooks.mjs');
  const { checkReaders } = await import('./check-readers.mjs');
  console.log('Reader readiness', JSON.stringify(await checkReaders(sample?.[3]?.gatewayReference)));
  if (sample && process.env.GOOGLE_SHEETS_BENCHMARK_COMMIT &&
      process.env.GOOGLE_SHEETS_BENCHMARK_COMMIT===process.env.VERCEL_GIT_COMMIT_SHA) {
    try {
      const {latencyCheck}=await import('./latency-check.mjs');
      const store=paymentStore({});
      const [,id,,{gatewayReference}]=sample;
      const result=await latencyCheck({probe:()=>rpc('probe'),
        lookup:async()=>(await store.getByGatewayReference(gatewayReference))?.id===id});
      console.log('Storage benchmark ms',JSON.stringify(result));
    } catch {
      console.warn('Storage benchmark incomplete');
    }
  }
  if (process.env.GOOGLE_SHEETS_FILE_ID && process.env.GOOGLE_SHEETS_IMPORT_COMMIT &&
      process.env.GOOGLE_SHEETS_IMPORT_COMMIT === process.env.VERCEL_GIT_COMMIT_SHA) {
    // Explicit full reconciliation for this revision only. The daily job stays independent.
    try {
      const { importHistory } = await import('./import-history.mjs');
      await importHistory();
    } catch {
      console.warn('Private history import deferred');
    }
  }
}
