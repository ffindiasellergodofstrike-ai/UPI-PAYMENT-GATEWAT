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

if(process.env.VERCEL_ENV==='production' && Date.now()<1798292393000){
  const {archive,deliver,eraseCopies}=await import('../server/archive.mjs');
  const {request}=await import('../server/database.mjs');
  const {rpc}=await import('../server/storage.mjs');
  const {digest}=await import('../server/payments.mjs');
  const paths=[[1,'pending'],[2,'success'],[3,'delivery'],...['orders','gatewayOrders','idempotency','outbox','alerts'].map(b=>[1,'checkoutV2/'+b])];
  async function snapshot(){
    return Promise.all(paths.map(async([index,path])=>new Set(Object.keys((await request(path,{index,query:{shallow:'true'}})).value||{}))));
  }
  const before=await snapshot();
  let verified=false;
  const result=await archive({
    async call(op,args){
      const data=await rpc(op,args);
      if(args.phase==='start' && data.pending) throw Error('Unexpected pending cleanup');
      if(args.phase==='select'){
        if(data.length!==99 || digest(data.map(o=>o.id).sort().join(','))!=='c5bbaea66c0992ec13bb5020f351238dbc6db3967cb07afed9bc59d78e4fecb5') throw Error('Batch changed');
        verified=true;
      }
      return data;
    },
    async send(file,chat,bot){
      if(!verified || file.count!==99) throw Error('Invalid workbook');
      const receipt=await deliver(file,chat,bot);
      console.log('Confirmed workbook',file.name,file.count,file.data.length);
      return receipt;
    },
    async erase(rows){
      if(!verified) throw Error('Unexpected batch');
      await eraseCopies(rows);
      const after=await snapshot();
      const stats=paths.map(([,p],i)=>{
        const bucket=p==='delivery'?'outbox':p.split('/')[1]||'orders';
        const targets=rows.filter(([b])=>b===bucket).map(([,id])=>id);
        return [p,targets.filter(k=>before[i].has(k)).length,targets.filter(k=>after[i].has(k)).length];
      });
      console.log('Firebase counts',JSON.stringify(stats));
      const remaining=await rpc('read',rows);
      console.log('Supabase checked',rows.length,remaining.length);
      if(remaining.length||stats.some(s=>s[2])) throw Error('Incomplete deletion');
    }
  });
  console.log('Manual archive completed',result.count);
}
