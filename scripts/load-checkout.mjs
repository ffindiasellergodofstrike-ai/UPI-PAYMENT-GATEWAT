// Local only. Run with node scripts/load-checkout.mjs. All external I/O is intercepted.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateway } from '../api/gateway.js';
import { paymentStore, digest } from '../server/payments.mjs';
import { newSiteKey } from '../server/storefronts.mjs';

const emulator = process.argv.includes('--emulator');
const local = globalThis.fetch;
const ns = 'demo-capacity-' + Date.now();
const address = path => 'http://127.0.0.1:9009/upigateway/checkoutV2/' + path + '.json?ns=' + ns;
const stores = 5, perStore = 300;
const config = { account: 'mock', vpa: 'test@paytm', name: 'Mock', origin: 'https://gateway.example' };
const db = new Map();
const keys = Array.from({ length: stores }, (_, i) => {
  const id = String(i+1).repeat(32);
  const key = newSiteKey(id);
  db.set('sites/'+id, { name: 'site'+i, id, active: true, keyHash: digest(key) });
  return key;
});
Object.assign(process.env, {
  FIREBASE_DATABASE_URL: 'https://test-only.firebaseio.com', FIREBASE_CLIENT_EMAIL: 'local@example.test',
  FIREBASE_PRIVATE_KEY: generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}),
  GATEWAY_SIGNING_SECRET:'mock-test'.repeat(5), GATEWAY_V2_ENABLED:'true', GMAIL_AUTO_CONFIRM:'false'
});
if (emulator) {
  const r = await local(address('sites'), {method:'PUT',body:JSON.stringify(Object.fromEntries(
    Array.from(db, ([k,v]) => [v.id,v])))});
  assert.ok(r.ok);
}
let writes=0, reads=0, next=0, peak=0;
globalThis.fetch = async (url, init) => {
  if (String(url)==='https://oauth2.googleapis.com/token') return Response.json({access_token:'mock'});
  assert.equal(url.origin,'https://test-only.firebaseio.com');
  assert.ok(url.pathname.startsWith('/upigateway/checkoutV2/'));
  const k=url.pathname.slice('/upigateway/checkoutV2/'.length,-5);
  const write=init.method==='PUT';
  if (write) {
    assert.equal(init.headers['if-match'],'null_etag');
    next=Math.max(performance.now(),next)+1; // model 1,000 writes/second
    writes++;
  } else { assert.equal(init.method,'GET'); reads++; }
  if (emulator) {
    const {Authorization, ...headers} = init.headers;
    const r = await local(address(k), {...init, headers});
    if (r.ok && write) db.set(k,JSON.parse(init.body));
    return r;
  }
  await sleep(20+(write?Math.max(0,next-performance.now()):0));
  if (write&&db.has(k)) return Response.json(db.get(k),{status:412,headers:{etag:'current'}});
  if (write) db.set(k,JSON.parse(init.body));
  return Response.json(db.get(k)??null);
};
const app=gateway({ dbConfigured:()=>true,readSettings:()=>config,paymentStore });
const start=performance.now();
const times=[], ids=new Set(), refs=new Set();
const counts=Array(stores).fill(0);
await Promise.all(Array.from({length:stores*perStore}, async (_,i)=>{
  const site=i%stores;
  const ref='order-'+Math.floor(i/stores);
  const req={ method:'POST',query:{action:'create'},headers:{authorization:'Bearer '+keys[site],'idempotency-key':ref},
    body:{reference:ref,amount:'499.00',customer:{name:'Test Buyer',email:'test@example.test',mobile:'9876543210'}} };
  const order=await app(req,{setHeader(){},status(code){this.code=code;return this},json(data){assert.equal(this.code,201,JSON.stringify(data).slice(0,60));return data}});
  assert.ok(order.qr.startsWith('data:image/png;base64,'));
  assert.equal(order.status,'pending');
  assert.equal(db.get('orders/'+order.id).siteName,'site'+site);
  assert.equal(db.get('gatewayOrders/'+order.gatewayReference),order.id);
  counts[site]++;ids.add(order.id);refs.add(order.gatewayReference);
  peak=Math.max(peak,process.memoryUsage().rss);
  times.push(Math.round(performance.now()-start));
}));
assert.equal(ids.size,stores*perStore);
assert.equal(refs.size,ids.size);
assert.ok(counts.every(n=>n===perStore));
times.sort((a,b)=>a-b);
const percentile=p=>times[Math.ceil(p*times.length)-1];
if (emulator) {
  const persisted = await (await local(address('orders'))).json();
  assert.equal(Object.keys(persisted).length,ids.size);
  for (const id of ids) assert.equal(persisted[id].gatewayReference,db.get('orders/'+id).gatewayReference);
}
console.log({emulator,counts,uniqueOrders:ids.size,uniqueReferences:refs.size,reads,writes,p50ms:percentile(.5),p95ms:percentile(.95),maxMs:percentile(1),peakRSSMiB:Math.ceil(peak/1048576)});
