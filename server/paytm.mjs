import { generatePaytmChecksum,verifyPaytmChecksum,getPaytmParamsString } from '../src/utils/crypto.ts';
function config(){
  const mid=process.env.PAYTM_MERCHANT_ID, key=process.env.PAYTM_MERCHANT_KEY, env=process.env.PAYMENT_ENV;
  if(!mid || !/^[A-Za-z0-9_-]{4,64}$/.test(mid) || !key || Buffer.byteLength(key)!==16 || !['sandbox','production'].includes(env))throw Error('Paytm configuration missing or invalid');
  return {mid,key,env,base:env==='production'?'https://secure.paytmpayments.com':'https://securestage.paytmpayments.com',website:process.env.PAYTM_WEBSITE || (env==='production'?'DEFAULT':'WEBSTAGING')};
}
export function paytmConfigured(){try{config();return true;}catch{return false;}}
export function environment(){return config().env;}
async function call(path,body){
  const c=config(), signature=generatePaytmChecksum(JSON.stringify(body),c.key);
  const r=await fetch(c.base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({body,head:{signature}}),signal:AbortSignal.timeout(12000)});
  if(!r.ok)throw Error('Paytm request failed');
  const j=await r.json();
  if(!j?.body || typeof j.head?.signature!=='string' || !verifyPaytmChecksum(JSON.stringify(j.body),c.key,j.head.signature))throw Error('Paytm response signature not verified');
  return j.body;
}
export async function initiate(order,callbackUrl){
  const c=config(), body={requestType:'Payment',mid:c.mid,websiteName:c.website,orderId:order.id,txnAmount:{value:(order.amount/100).toFixed(2),currency:'INR'},userInfo:{custId:'CUST_'+order.id},callbackUrl,enablePaymentMode:[{mode:'UPI'}]};
  const j=await call('/theia/api/v1/initiateTransaction?mid='+encodeURIComponent(c.mid)+'&orderId='+encodeURIComponent(order.id),body);
  if(j.resultInfo?.resultStatus!=='S' || typeof j.txnToken!=='string' || !j.txnToken)throw Error('Paytm did not authorize checkout');
  return {action:c.base+'/theia/api/v1/showPaymentPage?mid='+encodeURIComponent(c.mid)+'&orderId='+encodeURIComponent(order.id),mid:c.mid,orderId:order.id,txnToken:j.txnToken};
}
export async function status(order){
  const c=config(), j=await call('/v3/order/status',{mid:c.mid,orderId:order.id});
  if(j.orderId!==order.id || j.mid!==c.mid)throw Error('Paytm order identity mismatch');
  const s=j.resultInfo?.resultStatus;
  if(s==='TXN_SUCCESS'){
    if(!/^\d+(?:\.\d{1,2})?$/.test(String(j.txnAmount)) || Math.round(Number(j.txnAmount)*100)!==order.amount || j.paymentMode!=='UPI' || typeof j.txnId!=='string' || !j.txnId)throw Error('Paytm success integrity check failed');
    return {status:'SUCCESS',transactionId:j.txnId};
  }
  return {status:s==='TXN_FAILURE'?'FAILED':'PENDING'};
}
export function verifyCallback(fields){
  const c=config(), {CHECKSUMHASH,...body}=fields;
  return typeof CHECKSUMHASH==='string' && CHECKSUMHASH.length<512 && body.MID===c.mid && verifyPaytmChecksum(getPaytmParamsString(body),c.key,CHECKSUMHASH);
}
