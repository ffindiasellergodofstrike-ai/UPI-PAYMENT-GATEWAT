import { distributed, storageHealth } from '../server/storage.mjs';

// Preview builds use mocks only. Production probes write a single health marker
// in each RTDB. Never print response bodies, account IDs, credentials or URLs.
if (process.env.VERCEL_ENV === 'production') {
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
  if ((await rpc('archive',{phase:'check'})).version!==1) throw Error('Apply archive migration.');
  console.log('Archive configuration',process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID ? 'present' : 'paused');
  const checks=await rpc('reserveBatch',[{check:true},{check:true}]);
  if (checks.length!==2 || !checks.every(item=>item.ready)) throw Error('Apply batch reservation migration.');
  const entries=await rpc('page',{bucket:'orders'});
  const sample=entries.find(([,,,order])=>order.gatewayReference);
  if (sample) {
    const [,id,,{gatewayReference:reference}]=sample;
    const order=await paymentStore({}).getByGatewayReference(reference);
    if (!order || order.id!==id || order.gatewayReference!==reference) throw Error('Order lookup mismatch');
    console.log('Gateway indexed lookup verified');
  }
  await import('./check-webhooks.mjs');
}
if (process.env.VERCEL_ENV==='production' && Date.now()<1798292173000) {
  const {exportFile,exportOptions}=await import('../server/dashboard-export.mjs');
  const {deliver}=await import('../server/archive.mjs');
  const now=Date.now();
  const options=exportOptions({report:'orders',format:'xlsx'});
  options.name='Gateway_Delivery_Test.xlsx';
  const rows=['succeeded','expired','failed'].map((status,i)=>({
    id:'TEST-'+(i+1),reference:'DEMO-ONLY-'+(i+1),source:'storefront',siteId:'1'.repeat(32),
    siteName:'TEST ONLY',customer:{name:'Demo Customer '+(i+1),email:'demo'+i+'@example.invalid'},
    status:status==='expired'?'pending':status,requestedPaise:1000,payablePaise:1000,
    gatewayReference:'TEST-GWP-'+(i+1),createdAt:now-600000,expiresAt:now-300000,
    ...(i===0?{succeededAt:now-500000}:{} )
  }));
  const file=await exportFile(rows,options,now);
  if (file.count!==3 || file.data.subarray(0,2).toString()!=='PK') throw Error('Invalid fixture');
  const chat=process.env.TELEGRAM_CHAT_ID?.trim(), bot=process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!/^[1-9]\d{0,15}$/.test(chat||'') || !/^\d+:[\w-]{30,}$/.test(bot||'')) throw Error('Invalid Telegram configuration');
  try {
    await deliver(file,chat,bot,async(url,init)=>{
      const response=await fetch(url,init);
      console.log('Smoke HTTP',response.status);
      return response;
    });
    console.log('Private Telegram receipt verified',file.count,file.data.length);
  } catch { throw Error('Telegram receipt unavailable'); }
}
