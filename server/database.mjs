import { createSign } from 'node:crypto';
let cached;
function config(){
  const url=new URL(process.env.FIREBASE_DATABASE_URL || 'https://invalid.invalid');
  if(url.protocol!=='https:' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.(firebaseio\.com|firebasedatabase\.app)$/.test(url.hostname) || url.port || url.username || url.password || url.pathname!=='/' || url.search || url.hash) throw Error('Invalid database URL');
  const email=process.env.FIREBASE_CLIENT_EMAIL, key=process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g,'\n');
  if(!email || !key) throw Error('Database credentials missing');
  return {url:url.origin,email,key};
}
export function dbConfigured(){try{config();return true;}catch{return false;}}
async function token(){
  if(cached && cached.expires>Date.now()+60000)return cached.value;
  const {email,key}=config(), now=Math.floor(Date.now()/1000);
  const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const claim=enc({alg:'RS256',typ:'JWT'})+'.'+enc({iss:email,scope:'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
  const sig=createSign('RSA-SHA256').update(claim).sign(key).toString('base64url');
  const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:claim+'.'+sig}),signal:AbortSignal.timeout(8000)});
  if(!r.ok)throw Error('Database authentication failed');
  const j=await r.json();if(!j.access_token)throw Error('Database token missing');
  cached={value:j.access_token,expires:Date.now()+Number(j.expires_in||3600)*1000};return cached.value;
}
async function request(path,{method='GET',data,etag,query,readTag=false}={}){
  if(!/^[a-zA-Z0-9_/-]+$/.test(path))throw Error('Invalid database path');
  const {url}=config();
  const u=new URL(url+'/upigateway/'+path+'.json');
  for(const [k,v] of Object.entries(query||{}))u.searchParams.set(k,String(v));
  const headers={Authorization:'Bearer '+await token(),'Content-Type':'application/json'};
  if(readTag)headers['X-Firebase-ETag']='true';
  if(etag)headers['if-match']=etag;
  const r=await fetch(u,{method,headers,body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(8000)});
  if(r.status===412)return {conflict:true};
  if(!r.ok)throw Error('Database request failed');
  return {value:await r.json(),etag:r.headers.get('etag')};
}
export async function get(path,query){return (await request(path,{query})).value;}
export async function transaction(path,mutate){
  for(let i=0;i<6;i++){
    const r=await request(path,{readTag:true});if(!r.etag)throw Error('Database concurrency check missing');
    const next=mutate(r.value);if(next===undefined)return {changed:false,value:r.value};
    const w=await request(path,{method:'PUT',data:next,etag:r.etag});
    if(!w.conflict)return {changed:true,value:next};
  }
  throw Error('Database contention');
}
