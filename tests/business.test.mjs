import test from 'node:test';
import assert from 'node:assert/strict';
import { evidence,qr,account } from '../server/business.mjs';
const now=Date.now(),mid='ABCDEFGHIJ1234567890',o={id:'UPI'+'a'.repeat(28),amount:101,createdAt:now-10000,expiresAt:now+600000};
const good={STATUS:'TXN_SUCCESS',ORDERID:o.id,MID:mid,CURRENCY:'INR',PAYMENTMODE:'UPI',TXNAMOUNT:'1.01',TXNID:'TXN12345',BANKTXNID:'123456789012',TXNDATE:String(now)};
test('exact provider evidence',()=>assert.equal(evidence(good,o,mid,now).identityComplete,true));
test('incorrect amount, identity or time never accepted',()=>{for(const patch of [{TXNAMOUNT:'1.00'},{ORDERID:'OTHER'},{MID:'OTHER'},{TXNDATE:'0'},{PAYMENTMODE:'CARD'},{TXNID:''},{STATUS:'PENDING'}])assert.equal(evidence({...good,...patch},o,mid,now),null);});
test('missing identity requires review',()=>assert.equal(evidence({...good,MID:undefined},o,mid,now).identityComplete,false));
test('QR amount and reference are bound',async()=>{Object.assign(process.env,{PAYTM_MERCHANT_ID:mid,PAYTM_UPI_ID:'test@paytm',PAYTM_PAYEE_NAME:'Test Merchant'});const q=await qr({...o,account:account().fingerprint});const u=new URL(q.uri);assert.equal(u.searchParams.get('am'),'1.01');assert.equal(u.searchParams.get('tr'),o.id);assert.match(q.qr,/^data:image\/png;base64,/);});
