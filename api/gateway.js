import { createHash,createHmac,timingSafeEqual,randomBytes } from 'node:crypto';
import { get,transaction,dbConfigured } from '../server/database.mjs';
import { account,configured,lookupEnabled,autoConfirm,qr,lookup } from '../server/business.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&timingSafeEqual(Buffer.from(hash(a),'hex'),Buffer.from(hash(b),'hex'));
const secret=k=>{const v=process.env[k];return typeof v==='string'&&v.length>=32&&!/^YOUR_|^CHANGE_ME/i.test(v)?v:null;};
const auth=(req,k)=>{const v=secret(k);return !!v&&same(req.headers.authorization,'Bearer '+v);};
const fail=(status,message)=>Object.assign(Error(message),{status});
const idOK=x=>typeof x==='string'&&/^UPI[a-f0-9]{28}$/.test(x);
const path=id=>'businessOrders/'+id;
function appURL(){const u=new URL(process.env.APP_BASE_URL||'https://upigateway-eta.vercel.app');if(u.protocol!=='https:'||u.username||u.password||u.port||u.pathname!=='/'||u.search||u.hash)throw Error('Invalid app URL');return u.origin;}
function token(id){const k=secret('GATEWAY_SIGNING_SECRET');if(!k)throw fail(503,'Gateway signing secret not configured');return createHmac('sha256',k).update('business-checkout:'+id).digest('hex');}
const link=id=>appURL()+'/checkout.html#'+id+'.'+token(id);
function enabled(){return process.env.PAYMENTS_ENABLED==='true'&&dbConfigured()&&configured()&&!!secret('GATEWAY_API_KEY')&&!!secret('GATEWAY_SIGNING_SECRET');}
const json=(res,code,body)=>res.status(code).json(body);
function body(req){let b=req.body;if(Buffer.isBuffer(b))b=b.toString('utf8');if(typeof b==='string'){if(b.length>16384)throw fail(413,'Request too large');try{b=JSON.parse(b);}catch{throw fail(400,'Invalid JSON');}}if(!b||typeof b!=='object'||Array.isArray(b)||JSON.stringify(b).length>16384)throw fail(400,'Invalid request');return b;}
function view(o,merchant=false){const expired=o.expiresAt<=Date.now();return {id:o.id,reference:o.reference,amount:o.amount,status:o.status==='PENDING'&&expired?'EXPIRED':o.status,environment:'production',createdAt:o.createdAt,expiresAt:o.expiresAt,canPay:enabled()&&!expired&&o.status==='PENDING'&&o.account===account().fingerprint,transactionId:merchant&&o.status==='SUCCESS'?o.transactionId||null:null,verification:merchant?o.verification||null:undefined};}
async function order(id){if(!idOK(id))throw fail(400,'Invalid order ID');const o=await get(path(id));if(!o)throw fail(404,'Order not found');return o;}
async function claim(o,e){
 // Claim both identifiers before success. If a claim is already bound to another order, stop.
 for(const [kind,ref] of [['txn',e.transactionId],['utr',e.utr]]){
  if(!ref)continue;
  const c=await transaction('businessClaims/'+hash(kind+':'+ref),x=>x?undefined:{orderId:o.id,at:Date.now()});
  if(c.value?.orderId!==o.id)throw fail(409,'Payment reference already linked to a different order');
 }
}
async function refresh(o){
 if(['SUCCESS','REVIEW'].includes(o.status)||!lookupEnabled()||Date.now()>o.expiresAt+86400000||o.account!==account().fingerprint)return o;
 const lock=await transaction(path(o.id),x=>!x||x.status!=='PENDING'||Date.now()-(x.lastCheckedAt||0)<15000||Date.now()-(x.checkLease||0)<20000?undefined:{...x,lastCheckedAt:Date.now(),checkLease:Date.now()});
 if(!lock.changed)return lock.value;
 try{
  const e=await lookup(lock.value);
  if(!e){const r=await transaction(path(o.id),x=>x?.status==='PENDING'?{...x,checkLease:0}:undefined);return r.value;}
  await claim(o,e);
  const automatic=autoConfirm()&&e.identityComplete;
  const r=await transaction(path(o.id),x=>x?.status==='PENDING'?{...x,...e,status:automatic?'SUCCESS':'REVIEW',verification:automatic?'legacy_provider_match':'legacy_match_requires_review',checkLease:0,updatedAt:Date.now()}:undefined);
  return r.value;
 }catch{await transaction(path(o.id),x=>x?.status==='PENDING'?{...x,checkLease:0}:undefined);return (await get(path(o.id)));}
}
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
 try{
  const action=String(req.query?.action||'');
  if(action==='health'&&req.method==='GET')return json(res,200,{service:'UPI Gateway',status:'online'});
  // Short-lived capability, limited to a single fixed Rs 1 test order. No merchant secrets are returned.
  if(action==='controlled-test'&&req.method==='GET'){
   if(Date.now()>Date.parse('2026-12-01T12:35:00Z')||typeof req.query?.cap!=='string'||!same(hash(req.query.cap),'6492ae85f5ad5e247d0d461f4419ba8be83ce47447b9a34c7174aa4a063dab74'))throw fail(404,'Not found');
   if(!enabled())return json(res,503,{error:'Payment setup incomplete',databaseConfigured:dbConfigured(),merchantConfigured:configured(),apiConfigured:!!secret('GATEWAY_API_KEY'),signingConfigured:!!secret('GATEWAY_SIGNING_SECRET'),paymentsEnabled:process.env.PAYMENTS_ENABLED==='true'});
   const reference='LIVE-TEST-20261201-1739',a=account(),now=Date.now();
   const r=await transaction('businessReferences/'+hash(reference),x=>x?undefined:{id:'UPI'+randomBytes(14).toString('hex'),reference,amount:100,account:a.fingerprint,createdAt:now,expiresAt:now+15*60000});
   if(r.value.amount!==100||r.value.account!==a.fingerprint)throw fail(409,'Test reference conflict');
   const o=await transaction(path(r.value.id),x=>x?undefined:{...r.value,status:'PENDING',updatedAt:now});
   const current=await refresh(o.value),v=view(current,true);
   return json(res,200,{...v,checkoutUrl:link(v.id),...(v.canPay?await qr(current):{}),lookup:lookupEnabled(),autoConfirm:autoConfirm()});
  }
  if(req.method!=='POST')throw fail(405,'Method not allowed');
  const admin=auth(req,'GATEWAY_ADMIN_TOKEN'),merchant=auth(req,'GATEWAY_API_KEY'), b=body(req);
  if(action==='admin'){
   if(!admin)throw fail(401,'Unauthorized');
   let rows=null,database='not configured';
   if(dbConfigured()){try{rows=await get('businessOrders',{orderBy:'"createdAt"',limitToLast:100});database='connected';}catch{database='connection failed';}}
   return json(res,200,{database,paytm:configured()?'configured':'not configured',enabled:enabled()&&database==='connected',environment:'production',lookup:lookupEnabled(),autoConfirm:autoConfirm(),orders:Object.values(rows||{}).sort((a,b)=>b.createdAt-a.createdAt).map(o=>view(o,true))});
  }
  if(action==='create'){
   if(!admin&&!merchant)throw fail(401,'Unauthorized');
   if(!enabled())throw fail(503,'Payment service is not enabled');
   if(!Number.isSafeInteger(b.amount)||b.amount<100||b.amount>10000000||typeof b.reference!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(b.reference))throw fail(400,'Invalid reference or amount (100–10000000 paise)');
   const a=account(), now=Date.now(), index='businessReferences/'+hash(b.reference);
   const r=await transaction(index,x=>x?undefined:{id:'UPI'+randomBytes(14).toString('hex'),reference:b.reference,amount:b.amount,account:a.fingerprint,createdAt:now,expiresAt:now+15*60000});
   if(r.value.amount!==b.amount||r.value.account!==a.fingerprint)throw fail(409,'Reference already used with different payment details');
   const o=await transaction(path(r.value.id),x=>x?undefined:{...r.value,status:'PENDING',updatedAt:now});
   return json(res,o.changed?201:200,{...view(o.value,true),checkoutUrl:link(o.value.id)});
  }
  if(!['status','qr','confirm'].includes(action))throw fail(404,'Unknown endpoint');
  if(!idOK(b.id))throw fail(400,'Invalid order ID');
  if(!admin&&!merchant&&!same(b.token,token(b.id)))throw fail(401,'Unauthorized');
  const o=await order(b.id);
  if(action==='qr'){
   if(!view(o).canPay)throw fail(409,'Payment link unavailable');
   return json(res,200,await qr(o));
  }
  if(action==='confirm'){
   if(!admin)throw fail(401,'Unauthorized');
   // Administrator must independently check actual credit in the merchant portal.
   if(!['PENDING','REVIEW'].includes(o.status)||o.account!==account().fingerprint||b.confirmed!==true||b.amount!==o.amount||typeof b.transactionId!=='string'||!/^[A-Za-z0-9_-]{5,128}$/.test(b.transactionId)||o.transactionId&&o.transactionId!==b.transactionId)throw fail(400,'Independent merchant confirmation required');
   const e={transactionId:b.transactionId,utr:o.utr||null};await claim(o,e);
   const c=await transaction(path(o.id),x=>x&&['PENDING','REVIEW'].includes(x.status)&&(!x.transactionId||x.transactionId===e.transactionId)?{...x,...e,status:'SUCCESS',verification:'merchant_portal_confirmed',updatedAt:Date.now()}:undefined);
   if(c.value.status!=='SUCCESS'||c.value.transactionId!==e.transactionId)throw fail(409,'Order changed');
   return json(res,200,view(c.value,true));
  }
  return json(res,200,view(await refresh(o),admin||merchant));
 }catch(e){const code=Number.isInteger(e?.status)?e.status:503;return json(res,code,{error:code===503?'Service unavailable or configuration incomplete':e.message||'Request failed'});}
}
