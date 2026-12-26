import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import test from 'node:test';
import { paymentStore, digest } from '../server/payments.mjs';
import { storageHealth, rpc, supabaseStore, distributed } from '../server/storage.mjs';
import { copyRecords } from '../scripts/migrate-ledger.mjs';
import { sendEvent } from '../server/webhooks.mjs';
import { qrDataUrl } from '../server/qr.mjs';
import { sealHook } from '../server/site-hooks.mjs';

test('unknown storage selection fails closed',()=>{
  const old=process.env.GATEWAY_STORAGE_MODE;
  process.env.GATEWAY_STORAGE_MODE='typo';
  try { assert.throws(distributed); }
  finally {
    if (old===undefined) delete process.env.GATEWAY_STORAGE_MODE;
    else process.env.GATEWAY_STORAGE_MODE=old;
  }
});

test('no service key is sent to an invalid URL',async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('unexpected network'));
  process.env.SUPABASE_URL='https://project.supabase.co.example.org';
  process.env.SUPABASE_SERVICE_ROLE_KEY='mock';
  await assert.rejects(rpc('health'),{status:503});
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

test('real PostgREST, PostgreSQL and four local RTDB namespaces', {
  skip:process.env.TEST_LOCAL_STORAGE!=='1', timeout:180000
},async t=>{
  const local = globalThis.fetch;
  const ns='demo-integrate-'+Date.now();
  const address=(index,path)=>'http://127.0.0.1:9009/upigateway/'+path+'.json?ns='+ns+'-'+index;
  const get=async(i,path)=>(await local(address(i,path))).json();
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  for (let i=1;i<=4;i++) {
    const prefix=i===1?'FIREBASE_':'FIREBASE_'+i+'_';
    process.env[prefix+'DATABASE_URL']='https://demo-'+i+'.firebaseio.com';
    process.env[prefix+'CLIENT_EMAIL']='service'+i+'@example.test';
    process.env[prefix+'PRIVATE_KEY']=key;
  }
  Object.assign(process.env,{SUPABASE_URL:'https://demo.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'sb_secret_mock',
    GATEWAY_SIGNING_SECRET:'gw-'.repeat(16)});
  let failed=0;
  t.mock.method(globalThis,'fetch',async(target,options)=>{
    const u=new URL(target);
    if(u.hostname==='oauth2.googleapis.com'){
      const claim=JSON.parse(Buffer.from(options.body.get('assertion').split('.')[1],'base64url').toString());
      return Response.json({access_token:claim.iss});
    }
    if(u.hostname==='demo.supabase.co'){
      assert.equal(options.headers.apikey,'sb_secret_mock');
      const res=await local('http://127.0.0.1:3180'+u.pathname.slice('/rest/v1'.length),options);
      if(!res.ok) console.error('local PostgREST',await res.clone().text());
      return res;
    }
    const index=Number(/^demo-([1-4])\.firebaseio\.com$/.exec(u.hostname)?.[1]);
    assert.ok(index);
    if(failed===index) return new Response(null,{status:503});
    assert.equal(options.headers.Authorization,'Bearer service'+index+'@example.test');
    const {Authorization,...headers}=options.headers;
    return local(address(index,u.pathname.slice('/upigateway/'.length,-5)),{...options,headers});
  });
  const health=await storageHealth();
  assert.ok(health.distinct && health.supabase);
  if (!health.migrated) {
    await assert.rejects(supabaseStore().get('checkoutV2/orders/x'),{status:503});
    await rpc('commit',[['migration','ready',0,{at:Date.now()}]]);
  }
  const jobs=[];
  const db=supabaseStore(rpc,task=>jobs.push(task));
  const finish=()=>Promise.all(jobs.splice(0));
  const settings={account:'mock',gmailAutoConfirm:true};
  const store=paymentStore(settings,db);
  const siteId=digest(ns).slice(0,32), origin='https://demo.example';
  const site={id:siteId,origin,active:true,name:'Demo',keyHash:'mock',
    hook:{enabled:true,sealed:sealHook(siteId,origin,'signature'.repeat(5))}};
  await copyRecords({sites:{[siteId]:site}});
  await copyRecords({sites:{[siteId]:site}});
  await assert.rejects(copyRecords({sites:{[siteId]:{...site,active:false}}}),/conflict/);
  const now=Date.now();
  const input={now,amount:49900,source:'storefront',siteId,siteKeyHash:'mock',key:ns,reference:ns};
  const results=await Promise.all(Array.from({length:8},()=>store.create(input)));
  assert.equal(new Set(results.map(x=>x.order.id)).size,1);
  assert.equal(results.filter(x=>x.created).length,1);
  const {order}=results[0];
  await finish();
  assert.equal((await get(1,'pending/'+order.id)).status,'pending');
  await assert.rejects(store.create({...input,amount:50000}),{status:409});
  const alert={source:'gmail',eventId:ns,occurredAt:now+1000,amountPaise:49900,paytmReceiptId:order.gatewayReference.toLowerCase()};
  assert.equal((await store.observe({...alert,amountPaise:300,eventId:ns+'bad'},now+2000)).result,'unmatched');
  failed=2;
  const confirmed=await Promise.all([store.observe(alert,now+2000),store.observe(alert,now+2000)]);
  const event=confirmed[0].eventId;
  assert.ok(event && event===confirmed[1].eventId);
  await finish();
  assert.equal((await store.getByGatewayReference(order.gatewayReference)).status,'succeeded');
  assert.equal((await store.outbox())[event].body.payment.id,order.id);
  assert.equal(await get(2,'success/'+order.id),null);
  failed=0;
  await store.maintain();
  await finish();
  assert.equal((await get(2,'success/'+order.id)).status,'succeeded');
  assert.equal((await get(1,'pending/'+order.id)).status,'archived');
  assert.ok(await get(4,'health/maintenance'));
  let deliveries=0;
  await Promise.all([1,2].map(()=>sendEvent(store,settings,event,now+3000,async url=>{
    assert.equal(url,origin+'/api/payment-webhook');
    deliveries++;return new Response(null,{status:204});
  })));
  await finish();
  assert.equal(deliveries,1);
  assert.ok((await get(3,'delivery/'+event)).deliveredAt);
  assert.ok(!(await store.dueEvents(now+4000))[event]);
  await assert.rejects(store.fail(order.id),{status:409});
  const other=await store.create({...input,key:randomUUID()});
  await store.fail(other.order.id,now+1000);
  await finish();
  assert.equal((await get(1,'pending/'+other.order.id)).status,'failed');

  // Optional isolated load run. All external transports are intercepted above.
  const count = Number(process.env.TEST_STORAGE_BURST || 0);
  if (!count) return;
  assert.ok([700,1500].includes(count));
  const sites = Array.from({length:5},(_,n)=>({...site,id:digest(ns+'-'+n).slice(0,32),name:'Demo'+n}));
  await Promise.all(sites.map(s=>store.createSite(s)));
  const start=performance.now();
  const times=[];
  const orders=await Promise.all(Array.from({length:count},async (_,i)=>{
    const site=sites[i%5];
    const result=await store.create({...input,siteId:site.id,key:ns+'-'+i,reference:'ticket-'+i});
    assert.equal(result.order.siteId,site.id);
    assert.ok(qrDataUrl('upi://pay?pa=demo%40paytm&am=499.00&cu=INR&tr='+result.order.gatewayReference).startsWith('data:image/png'));
    times.push(performance.now()-start);
    return result.order;
  }));
  assert.equal(new Set(orders.map(o=>o.gatewayReference)).size,count);
  assert.equal(new Set(orders.map(o=>o.id)).size,count);
  const pending=await finish();
  assert.ok(pending.every(r=>r.deferred===0));
  const begin=performance.now();
  const batches=[];
  for(let i=0;i<count;i+=8) batches.push(orders.slice(i,i+8));
  const ids=new Set();
  await Promise.all(Array.from({length:5},async()=>{
    while(batches.length) {
      const group=batches.shift();
      const outcomes=await store.observeBatch(group.map(o=>({source:'gmail',eventId:o.id,
        evidence:{...alert,eventId:o.id,paytmReceiptId:o.gatewayReference.toLowerCase()}})),now+2000);
      outcomes.forEach((result,i)=>{
        assert.equal(result.result,'succeeded');
        assert.equal(result.orderId,group[i].id);
        ids.add(result.eventId);
      });
    }
  }));
  assert.equal(ids.size,count);
  const confirmMs=performance.now()-begin;
  const finished=await finish();
  assert.ok(finished.every(r=>r.deferred===0));
  const entries=await store.outbox();
  for(const id of ids) {
    const event=entries[id];
    assert.equal(event.siteId,event.body.siteId);
    assert.equal(event.body.payment.status,'succeeded');
  }
  console.log({count,perSite:count/5,p95ms:Math.round(times[Math.ceil(count*.95)-1]),
    maxMs:Math.round(times.at(-1)),confirmationMs:Math.round(confirmMs),outbox:ids.size});
});
