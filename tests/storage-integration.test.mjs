import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import test from 'node:test';
import { gateway } from '../api/gateway.js';
import { paymentStore, digest } from '../server/payments.mjs';
import { storageHealth, rpc, supabaseStore, distributed } from '../server/storage.mjs';
import { copyRecords } from '../scripts/migrate-ledger.mjs';
import { sendEvent } from '../server/webhooks.mjs';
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
  let droppedReply;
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
      if (droppedReply && u.pathname.endsWith('/upi_gateway_reserve') &&
          JSON.parse(options.body).args?.key === droppedReply.key && !droppedReply.id) {
        const saved = await res.json();
        assert.equal(saved.created, true);
        droppedReply.id = saved.order.id;
        droppedReply.ref = saved.order.gatewayReference;
        throw new TypeError('Simulated lost response after commit');
      }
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
    assert.deepEqual(await rpc('reserve',{check:true}),{error:'not_ready'});
    await rpc('commit',[['migration','ready',0,{at:Date.now()}]]);
  }
  assert.deepEqual(await rpc('reserve',{check:true}),{ready:true});
  const jobs=[];
  const db=supabaseStore(rpc,task=>jobs.push(task));
  const finish=()=>Promise.all(jobs.splice(0));
  const settings={account:'mock',gmailAutoConfirm:true,vpa:'fixture@paytm',name:'Fixture',origin:'https://gateway.example'};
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
  const newKey = ns+'-dropped';
  await assert.rejects(store.create({...input,key:newKey,siteKeyHash:'wrong'}),{status:401});
  await assert.rejects(store.create({...input,key:newKey,returnUrl:'https://elsewhere.example'}),{status:400});
  droppedReply = { key: digest(newKey) };
  const timings = {};
  const recovered = await store.create({...input,key:newKey,returnUrl:origin+'/done'},timings);
  assert.equal(recovered.created,false);
  assert.equal(recovered.order.id,droppedReply.id);
  assert.equal(recovered.order.gatewayReference,droppedReply.ref);
  assert.equal(timings.supabaseAttempts,2);
  assert.equal(timings.supabaseFirstFailure,'supabase_network');
  await store.maintain();
  await finish();
  assert.equal((await get(1,'pending/'+recovered.order.id)).status,'pending');
  const alert={source:'gmail',eventId:ns,occurredAt:now+1000,amountPaise:49900,paytmReceiptId:order.gatewayReference.toLowerCase()};
  assert.equal((await store.observe({...alert,amountPaise:300,eventId:ns+'bad'},now+2000)).result,'unmatched');
  failed=2;
  const confirmed=await Promise.all([store.observe(alert,now+2000),store.observe(alert,now+2000)]);
  const event=confirmed[0].eventId;
  assert.ok(event && event===confirmed[1].eventId);
  assert.deepEqual(await store.pendingWebhookIds([event],now+2000),[event]);
  await finish();
  assert.equal((await store.getByGatewayReference(order.gatewayReference)).status,'succeeded');
  assert.equal((await store.outbox())[event].body.payment.id,order.id);
  assert.equal(await get(2,'success/'+order.id),null);
  failed=0;
  assert.equal((await db.runProjectionWorker()).pending,false);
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
  assert.deepEqual(await store.pendingWebhookIds([event],now+4000),[]);
  assert.ok(!(await store.dueEvents(now+4000))[event]);
  await assert.rejects(store.fail(order.id),{status:409});
  const other=await store.create({...input,key:randomUUID()});
  await store.fail(other.order.id,now+1000);
  await finish();
  assert.equal((await get(1,'pending/'+other.order.id)).status,'failed');

  // Optional isolated load run. All external transports are intercepted above.
  const count = Number(process.env.TEST_STORAGE_BURST || 0);
  if (!count) return;
  const concurrency = Number(process.env.TEST_STORAGE_CONCURRENCY || count);
  assert.ok(Number.isSafeInteger(count) && count>0 && count<=1500);
  assert.ok(Number.isSafeInteger(concurrency) && concurrency>0 && concurrency<=count);
  const sites = Array.from({length:5},(_,n)=>{
    const id=digest(ns+'-'+n).slice(0,32);
    const credential='gw_site_'+id+'_'+'A'.repeat(43);
    return {...site,id,credential,name:'Demo'+n,keyHash:digest(credential)};
  });
  await Promise.all(sites.map(({credential,...entry})=>store.createSite(entry)));
  const app = gateway({ paymentStore: () => store, dbConfigured: () => true, readSettings: () => settings });
  process.env.GATEWAY_V2_ENABLED='true';
  const start=performance.now();
  const times=[], orders=[];
  let cursor=0;
  await Promise.all(Array.from({length:concurrency},async ()=>{
    while (cursor<count) {
      const i=cursor++, site=sites[i%5];
      const sentAt=performance.now();
      let status;
      const headers={};
      const result=await app({method:'POST',query:{action:'create'},headers:{
        authorization:'Bearer '+site.credential,'idempotency-key':ns+'-'+i
      },body:{amount:'499.00',reference:'ticket-'+i}},{
        setHeader(key,value){headers[key]=value;},status(code){status=code;return this;},json(value){return value;}
      });
      assert.equal(status,201,JSON.stringify(result));
      assert.ok(headers['x-gateway-request-id']);
      assert.match(result.qr,/^data:image\/png;base64,/);
      times.push(performance.now()-sentAt);
      orders.push({...result,siteId:site.id});
    }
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
        evidence:{...alert,eventId:o.id,occurredAt:o.createdAt+1000,paytmReceiptId:o.gatewayReference.toLowerCase()}})),Date.now()+2000);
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
  const expectedSites=new Map(orders.map(order=>[order.id,order.siteId]));
  for(const id of ids) {
    const event=entries[id];
    assert.equal(event.siteId,expectedSites.get(event.body.payment.id));
    assert.equal(event.siteId,event.body.siteId);
    assert.equal(event.body.payment.status,'succeeded');
  }
  times.sort((a,b)=>a-b);
  console.log({count,concurrency,p95ms:Math.round(times[Math.ceil(count*.95)-1]),
    maxMs:Math.round(times.at(-1)),elapsedMs:Math.round(begin-start),confirmationMs:Math.round(confirmMs),outbox:ids.size});
});
