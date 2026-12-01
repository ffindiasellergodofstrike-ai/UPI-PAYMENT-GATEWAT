import QRCode from 'qrcode';
import { createHash } from 'node:crypto';
const sha=s=>createHash('sha256').update(s).digest('hex');
export function account(){
 const mid=process.env.PAYTM_MERCHANT_ID||'',vpa=process.env.PAYTM_UPI_ID||'',name=(process.env.PAYTM_PAYEE_NAME||'').trim();
 if(!/^[A-Za-z0-9]{20}$/.test(mid)||!/^[-.A-Za-z0-9_]{2,128}@[A-Za-z0-9.-]{2,64}$/.test(vpa)||!name||name.length>80||/[\x00-\x1f]/.test(name))throw Error('Merchant configuration invalid');
 return {mid,vpa,name,fingerprint:sha(mid+'\0'+vpa.toLowerCase())};
}
export function configured(){try{account();return true;}catch{return false;}}
export function lookupEnabled(){return process.env.PAYTM_LEGACY_LOOKUP_ENABLED==='true';}
export function autoConfirm(){return lookupEnabled()&&process.env.PAYTM_AUTO_CONFIRM_ENABLED==='true';}
export async function qr(order){
 const a=account();if(order.account!==a.fingerprint)throw Error('Merchant account changed');
 const p=new URLSearchParams({pa:a.vpa,pn:a.name,am:(order.amount/100).toFixed(2),cu:'INR',tr:order.id,tn:order.id});
 const uri='upi://pay?'+p.toString().replace(/\+/g,'%20');
 return {uri,qr:await QRCode.toDataURL(uri,{width:320,margin:3,errorCorrectionLevel:'M'})};
}
function timestamp(v){
 if(typeof v!=='string'&&typeof v!=='number')return NaN;
 const s=String(v).trim();
 if(/^\d{10}$/.test(s))return Number(s)*1000;
 if(/^\d{13}$/.test(s))return Number(s);
 if(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(s))return Date.parse(s.replace(' ','T')+'+05:30');
 if(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(s))return Date.parse(s.replace(' ','T'));
 return NaN;
}
export function evidence(data,order,mid,now=Date.now()){
 if(!data||data.STATUS!=='TXN_SUCCESS')return null;
 if(data.ORDERID!==order.id||String(data.CURRENCY||'INR')!=='INR'||!(/^\d+(?:\.\d{1,2})?$/).test(String(data.TXNAMOUNT))||Math.round(Number(data.TXNAMOUNT)*100)!==order.amount)return null;
 if(data.MID!=null&&data.MID!==mid)return null;
 if(data.PAYMENTMODE!=null&&data.PAYMENTMODE!=='UPI')return null;
 const txn=typeof data.TXNID==='string'?data.TXNID.trim():'',utr=typeof data.BANKTXNID==='string'?data.BANKTXNID.trim():'';
 if(!txn||!/^[A-Za-z0-9_-]{5,128}$/.test(txn)||utr&&!/^[A-Za-z0-9_-]{5,128}$/.test(utr))return null;
 const occurred=timestamp(data.TXNDATE??data.TXNDATETIME??data.txnDate);
 if(!Number.isFinite(occurred)||occurred<order.createdAt-60000||occurred>order.expiresAt+60000||occurred>now+60000)return null;
 return {transactionId:txn,utr:utr||null,paidAt:occurred,identityComplete:data.MID===mid&&data.CURRENCY==='INR'&&data.PAYMENTMODE==='UPI'};
}
export async function lookup(order){
 const a=account();if(!lookupEnabled()||order.account!==a.fingerprint)throw Error('Verification not enabled for this merchant');
 // Legacy Mayank integration: only query orders created by this application, for the configured merchant.
 const u=new URL('https://securegw.paytm.in/merchant-status/getTxnStatus');
 u.searchParams.set('JsonData',JSON.stringify({MID:a.mid,ORDERID:order.id}));
 const r=await fetch(u,{headers:{Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(8000)});
 if(!r.ok)throw Error('Provider status unavailable');
 const j=await r.json();
 if(!j||typeof j!=='object')throw Error('Invalid provider response');
 return evidence(j,order,a.mid);
}
