const $=id=>document.getElementById(id),[id,token]=location.hash.slice(1).split('.');
let busy=false,done=false,shown=false;
async function call(action){const r=await fetch('/api/gateway?action='+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,token}),cache:'no-store'});const j=await r.json();if(!r.ok)throw Error(j.error||'Request failed');return j;}
async function check(){if(busy||done)return;busy=true;try{const o=await call('status');$('amount').textContent=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(o.amount/100);$('reference').textContent='Order '+o.reference+' · '+o.id;$('check').hidden=false;
 if(o.status==='SUCCESS'){$('status').textContent='Payment confirmed successfully.';done=true;$('payment').hidden=true;$('check').hidden=true;}
 else if(o.status==='REVIEW'){$('status').textContent='Payment information found. Awaiting merchant confirmation.';$('payment').hidden=true;}
 else if(!o.canPay){$('status').textContent=o.status==='EXPIRED'?'Payment link expired. Contact the merchant if already paid.':'Payment is currently unavailable.';$('payment').hidden=true;}
 else{$('status').textContent='Awaiting confirmed payment';if(!shown){const p=await call('qr');if(!/^upi:\/\/pay\?/.test(p.uri)||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(p.qr))throw Error('Invalid payment details');$('qr').src=p.qr;$('intent').href=p.uri;shown=true;}$('payment').hidden=false;}
 }catch(e){$('status').textContent=e.message;$('check').hidden=false;$('payment').hidden=true;}finally{busy=false;}}
$('check').addEventListener('click',check);
if(/^UPI[a-f0-9]{28}$/.test(id||'')&&/^[a-f0-9]{64}$/.test(token||'')){check();setInterval(check,16000);}else{$('amount').textContent='Invalid payment link';$('status').textContent='Ask the merchant for a valid payment link.';}
