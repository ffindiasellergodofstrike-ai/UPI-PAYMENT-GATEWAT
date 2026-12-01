const $=id=>document.getElementById(id);
const [id,token]=location.hash.slice(1).split('.');
let busy=false,done=false;
async function call(action){const r=await fetch('/api/gateway?action='+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,token}),cache:'no-store'});const j=await r.json();if(!r.ok)throw Error(j.error||'Request failed');return j;}
async function check(){if(busy||done)return;busy=true;try{const o=await call('status');$('amount').textContent=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(o.amount/100);$('reference').textContent='Order '+o.reference;$('mode').textContent=o.environment==='sandbox'?'Sandbox test — no real payment':'';$('pay').hidden=!o.canPay;$('check').hidden=false;
 if(o.status==='SUCCESS'){$('status').textContent=o.environment==='sandbox'?'Test payment verified.':'Payment verified successfully.';done=true;$('pay').hidden=true;$('check').hidden=true;}
 else if(o.status==='FAILED'){$('status').textContent='Payment unsuccessful. Contact the merchant if money was debited.';$('pay').hidden=true;}
 else $('status').textContent=o.canPay?(o.status==='CREATED'?'Ready to pay':'Awaiting verified payment'):'Payment link expired. We will still check for a completed payment.';
 }catch(e){$('status').textContent=e.message;$('check').hidden=false;$('pay').hidden=true;}finally{busy=false;}}
$('check').addEventListener('click',check);
$('pay').addEventListener('click',async()=>{if(busy)return;busy=true;$('pay').disabled=true;try{const s=await call('start');const u=new URL(s.action);if(u.protocol!=='https:'||!['secure.paytmpayments.com','securestage.paytmpayments.com'].includes(u.hostname)||u.pathname!=='/theia/api/v1/showPaymentPage')throw Error('Invalid checkout destination');const f=document.createElement('form');f.method='POST';f.action=u.href;for(const [k,v] of Object.entries({mid:s.mid,orderId:s.orderId,txnToken:s.txnToken})){const i=document.createElement('input');i.type='hidden';i.name=k;i.value=v;f.append(i);}document.body.append(f);f.submit();}catch(e){$('status').textContent=e.message;$('pay').disabled=false;busy=false;}});
if(/^UPI_[a-f0-9]{32}$/.test(id||'')&&/^[a-f0-9]{64}$/.test(token||'')){check();setInterval(check,15000);}else{$('amount').textContent='Invalid payment link';$('status').textContent='Ask the merchant for a valid payment link.';}

