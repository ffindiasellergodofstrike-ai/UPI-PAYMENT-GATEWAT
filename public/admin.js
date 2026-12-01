let token='';
const $=id=>document.getElementById(id);
const money=n=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(n/100);
async function call(action,data={}){
 const r=await fetch('/api/gateway?action='+action,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data),cache:'no-store'});
 const j=await r.json();if(!r.ok)throw Error(j.error||'Request failed');return j;
}
function cell(tr,v){const td=document.createElement('td');td.textContent=String(v??'—');tr.append(td);return td;}
async function load(){
 const d=await call('admin');
 $('login').hidden=true;$('dashboard').hidden=false;$('logout').hidden=false;
 $('database').textContent=d.database;$('paytm').textContent=d.paytm;$('environment').textContent=d.environment;$('enabled').textContent=d.enabled?'Enabled':'Disabled';$('createButton').disabled=!d.enabled;
 const success=d.orders.filter(o=>o.status==='SUCCESS'&&o.environment==='production');
 $('total').textContent=money(success.reduce((n,o)=>n+o.amount,0));$('paid').textContent=String(success.length);$('pending').textContent=String(d.orders.filter(o=>['PENDING','CREATED'].includes(o.status)).length);
 $('orders').replaceChildren();
 for(const o of d.orders){const tr=document.createElement('tr');cell(tr,o.reference);cell(tr,money(o.amount));const s=cell(tr,o.status);s.className='status '+o.status.toLowerCase();cell(tr,o.environment);cell(tr,new Date(o.createdAt).toLocaleString('en-IN'));const td=cell(tr,'');const b=document.createElement('button');b.textContent='Verify';b.disabled=o.status==='SUCCESS';b.addEventListener('click',async()=>{b.disabled=true;try{const j=await call('status',{id:o.id});$('message').textContent='Order '+o.reference+': '+j.status;await load();}catch(e){$('message').textContent=e.message;b.disabled=false;}});td.append(b);$('orders').append(tr);}
 if(!d.orders.length){const tr=document.createElement('tr');const td=cell(tr,'No payments yet.');td.colSpan=6;$('orders').append(tr);}
}
$('loginForm').addEventListener('submit',async e=>{e.preventDefault();token=$('adminToken').value;$('adminToken').value='';$('loginMessage').textContent='Signing in…';try{await load();$('loginMessage').textContent='';}catch(e){token='';$('loginMessage').textContent=e.message;}});
$('logout').addEventListener('click',()=>{token='';location.reload();});
$('reload').addEventListener('click',()=>load().catch(e=>$('message').textContent=e.message));
$('create').addEventListener('submit',async e=>{e.preventDefault();const [whole,fraction='']=$('amount').value.trim().split('.');const amount=Number(whole)*100+Number(fraction.padEnd(2,'0'));$('createButton').disabled=true;$('result').hidden=true;try{const d=await call('create',{reference:$('reference').value.trim(),amount});$('link').value=d.checkoutUrl;$('result').hidden=false;$('message').textContent='Payment link created.';await load();}catch(e){$('message').textContent=e.message;$('createButton').disabled=false;}});
$('copy').addEventListener('click',async()=>{try{await navigator.clipboard.writeText($('link').value);$('message').textContent='Copied.';}catch{$('link').select();$('message').textContent='Select and copy the link.';}});

