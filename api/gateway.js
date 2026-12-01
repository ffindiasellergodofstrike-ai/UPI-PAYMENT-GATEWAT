import { createHash,createHmac,timingSafeEqual } from 'node:crypto';
import { get,transaction,dbConfigured } from '../server/database.mjs';
import { initiate,status,verifyCallback,paytmConfigured,environment } from '../server/paytm.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&timingSafeEqual(Buffer.from(hash(a),'hex'),Buffer.from(hash(b),'hex'));
const secret=k=>{const v=process.env[k];return typeof v==='string'&&v.length>=32&&!/^YOUR_|^CHANGE_ME/i.test(v)?v:null;};
const auth=(req,k)=>{const v=secret(k);return !!v&&same(req.headers.authorization,'Bearer '+v);};
const fail=(status,message)=>Object.assign(Error(message),{status});
const idOK=x=>typeof x==='string'&&/^UPI_[a-f0-9]{32}$/.test(x);
function appURL(){const u=new URL(process.env.APP_BASE_URL||'https://upigateway-eta.vercel.app');if(u.protocol!=='https:'||u.username||u.password||u.port||u.pathname!=='/'||u.search||u.hash)throw Error('Invalid app URL');return u.origin;}
function checkoutToken(id){const k=secret('GATEWAY_SIGNING_SECRET');if(!k)throw fail(503,'Gateway signing secret not configured');return createHmac('sha256',k).update('checkout:'+id).digest('hex');}
const checkoutURL=id=>appURL()+'/checkout.html#'+id+'.'+checkoutToken(id);
function enabled(){return process.env.PAYMENTS_ENABLED==='true'&&dbConfigured()&&paytmConfigured()&&!!secret('GATEWAY_API_KEY')&&!!secret('GATEWAY_SIGNING_SECRET');}
function json(res,code,body){res.status(code).json(body);}
function body(req){let b=req.body;if(Buffer.isBuffer(b))b=b.toString('utf8');if(typeof b==='string'){if(b.length>16384)throw fail(413,'Request too large');try{b=JSON.parse(b);}catch{throw fail(400,'Invalid JSON');}}if(!b||typeof b!=='object'||Array.isArray(b)||JSON.stringify(b).length>16384)throw fail(400,'Invalid request body');return b;}
function view(o){return {id:o.id,reference:o.reference,amount:o.amount,status:o.status,environment:o.environment,createdAt:o.createdAt,expiresAt:o.expiresAt,transactionId:o.transactionId||null,canPay:o.status==='CREATED'&&o.expiresAt>Date.now()||o.status==='PENDING'&&o.expiresAt>Date.now(),updatedAt:o.updatedAt||o.createdAt};}
async function order(id){if(!idOK(id))throw fail(400,'Invalid order ID');const o=await get('orders/'+id);if(!o)throw fail(404,'Order not found');return o;}
async function refresh(o,force=false){
  if(o.status==='SUCCESS'||o.status==='CREATED'&&!o.initiationAttempted)return o;
  if(o.environment!==environment())throw fail(409,'Order environment does not match current Paytm mode');
  const lease=await transaction('orders/'+o.id,x=>{if(!x||x.status==='SUCCESS'||(!force&&Date.now()-(x.lastCheckedAt||0)<12000)||Date.now()-(x.checkLease||0)<15000)return undefined;return {...x,checkLease:Date.now(),lastCheckedAt:Date.now()};});
  if(!lease.changed)return lease.value;
  try{
    const result=await status(lease.value);
    const r=await transaction('orders/'+o.id,x=>{if(!x||x.status==='SUCCESS')return undefined;return {...x,status:result.status,transactionId:result.transactionId||null,updatedAt:Date.now(),checkLease:0};});
    return r.value;
  }catch(e){await transaction('orders/'+o.id,x=>x&&x.status!=='SUCCESS'?{...x,checkLease:0}:undefined);throw fail(502,'Payment status unavailable; no payment has been confirmed');}
}
async function start(o){
  if(!enabled())throw fail(503,'Payment service is not enabled');
  if(o.environment!==environment()||o.expiresAt<=Date.now()||!['CREATED','PENDING'].includes(o.status))throw fail(409,'Order cannot be paid');
  if(o.session)return o.session;
  const lock=await transaction('orders/'+o.id,x=>{if(!x||x.session||!['CREATED','PENDING'].includes(x.status)||x.expiresAt<=Date.now()||Date.now()-(x.startLease||0)<30000)return undefined;return {...x,initiationAttempted:true,startLease:Date.now(),status:'PENDING'};});
  if(!lock.changed){if(lock.value?.session&&lock.value.expiresAt>Date.now()&&['CREATED','PENDING'].includes(lock.value.status))return lock.value.session;throw fail(409,'Payment is being initialized or is no longer payable');}
  try{
    const session=await initiate(lock.value,appURL()+'/api/gateway?action=callback');
    const r=await transaction('orders/'+o.id,x=>x&&x.status==='PENDING'?{...x,session,startLease:0,updatedAt:Date.now()}:undefined);
    if(!r.changed)throw fail(409,'Order status changed');
    return session;
  }catch(e){await transaction('orders/'+o.id,x=>x&&x.status==='PENDING'?{...x,startLease:0}:undefined);throw fail(502,'Paytm checkout could not be initialized. Check merchant API access and configuration.');}
}
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
  try{
    const action=String(req.query?.action||'');
    if(action==='health'&&req.method==='GET')return json(res,200,{service:'UPI Gateway',status:'online'});
    if(req.method!=='POST')throw fail(405,'Method not allowed');
    if(action==='callback'){
      let fields=req.body;if(Buffer.isBuffer(fields))fields=fields.toString('utf8');
      if(typeof fields==='string'){if(fields.length>16384)throw fail(413,'Request too large');fields=Object.fromEntries(new URLSearchParams(fields));}
      if(!fields||typeof fields!=='object'||Array.isArray(fields)||JSON.stringify(fields).length>16384||Object.values(fields).some(v=>typeof v!=='string')||!idOK(fields.ORDERID)||!verifyCallback(fields))throw fail(400,'Invalid payment callback');
      const o=await order(fields.ORDERID);
      try{await refresh(o,true);}catch{/* Checkout polling can reconcile a delayed status; callback is not proof of payment. */}
      res.setHeader('Location',checkoutURL(o.id));return res.status(303).end();
    }
    const isAdmin=auth(req,'GATEWAY_ADMIN_TOKEN'), isMerchant=auth(req,'GATEWAY_API_KEY');
    if(action==='admin'){
      if(!isAdmin)throw fail(401,'Unauthorized');
      const ready=dbConfigured(), online=ready?await get('orders',{orderBy:'"createdAt"',limitToLast:100}):null;
      return json(res,200,{database:ready?'connected':'not configured',paytm:paytmConfigured()?'configured':'not configured',enabled:enabled(),environment:process.env.PAYMENT_ENV||'unset',orders:Object.values(online||{}).sort((a,b)=>b.createdAt-a.createdAt).map(view)});
    }
    const b=body(req);
    if(action==='create'){
      if(!isAdmin&&!isMerchant)throw fail(401,'Unauthorized');
      if(!enabled())throw fail(503,'Payment service is not enabled');
      if(!Number.isSafeInteger(b.amount)||b.amount<100||b.amount>10000000||typeof b.reference!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(b.reference))throw fail(400,'Amount must be 100–10000000 paise and reference must be alphanumeric (hyphen/underscore allowed)');
      const env=environment(), id='UPI_'+hash(env+':'+b.reference).slice(0,32), now=Date.now();
      const r=await transaction('orders/'+id,x=>x?undefined:{id,reference:b.reference,amount:b.amount,environment:env,status:'CREATED',createdAt:now,expiresAt:now+15*60000,updatedAt:now});
      if(r.value.amount!==b.amount||r.value.reference!==b.reference)throw fail(409,'Reference already used with different payment details');
      return json(res,r.changed?201:200,{...view(r.value),checkoutUrl:checkoutURL(id)});
    }
    if(!['status','start'].includes(action))throw fail(404,'Unknown endpoint');
    if(!idOK(b.id))throw fail(400,'Invalid order ID');
    if(!isAdmin&&!isMerchant&&!same(b.token,checkoutToken(b.id)))throw fail(401,'Unauthorized');
    const o=await order(b.id);
    if(action==='start')return json(res,200,await start(o));
    const updated=await refresh(o);
    return json(res,200,view(updated));
  }catch(e){const code=Number.isInteger(e?.status)?e.status:503;return json(res,code,{error:code===503?'Service unavailable or configuration incomplete':e.message||'Request failed'});}
}
