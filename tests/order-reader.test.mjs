import test from 'node:test';
import assert from 'node:assert/strict';
import { orderReader } from '../scripts/bot-orders.mjs';
import { checkMailbox } from '../server/gmail.mjs';
import { checkBot, checkReaders } from '../scripts/check-readers.mjs';
import { gateway } from '../api/gateway.js';

const key='local-read-key-'.repeat(4);
const id='12345678-1234-4234-8234-123456789123';
const gwp='GWP12345678912345';
const order={id,gatewayReference:gwp,reference:'cart',requestedPaise:200,payablePaise:200,
  status:'succeeded',createdAt:Date.now()-900000,expiresAt:Date.now()-600000};
process.env.GATEWAY_BOT_READ_KEY=key;
process.env.GMAIL_AUTO_CONFIRM='true';

test('bot helper uses only the intended origin and follows cursors until the last page',async()=>{
  const cursors=[];
  const reader=orderReader({key,fetcher:async (url,options)=>{
    assert.equal(url.origin,'https://upi-payment-gatewat-lac.vercel.app');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,'Bearer '+key);
    assert.equal(url.searchParams.get('action'),'bot-orders');
    assert.ok(!url.toString().includes(key));
    if (url.searchParams.has('id')) return Response.json(order);
    const cursor=url.searchParams.get('cursor');
    cursors.push(cursor);
    return Response.json(cursor?{orders:[{id:'second'}],nextCursor:null}:{orders:[order],nextCursor:'100:'+id});
  }});
  assert.equal((await reader.get(gwp)).status,'succeeded');
  assert.equal((await reader.get(id)).gatewayReference,gwp);
  await assert.rejects(reader.get('bad-id'),/GWP/);
  const ids=[];
  for await (const row of reader.all()) ids.push(row.id);
  assert.deepEqual(ids,[id,'second']);
  assert.deepEqual(cursors,[null,'100:'+id]);
});

test('reader refuses a mismatched order, a repeated cursor or an authentication error',async()=>{
  const bad=orderReader({key,fetcher:async()=>Response.json({id:'unrelated',orders:[order],nextCursor:'again'})});
  await assert.rejects(bad.get(id),/mismatch/);
  const scan=bad.all();
  await scan.next();
  await assert.rejects(scan.next(),/cursor/);
  const denied=orderReader({key,fetcher:async()=>new Response('private',{status:401})});
  await assert.rejects(denied.get(id),{status:401,message:'Order lookup returned HTTP 401'});
});

test('in-process smoke test covers first page and both lookup keys without contacting a storefront',async()=>{
  const calls=[];
  const handler=gateway({paymentStore:()=>({botOrders:async args=>{calls.push(args);return [order];}})});
  assert.equal(await checkBot(gwp,handler),true);
  assert.deepEqual(calls,[{createdAt:0,id:'',limit:100},{lookup:gwp},{lookup:id}]);
  const result=await checkReaders(gwp,{mailbox:async()=>{ throw Object.assign(Error('private error'),{gmailStatus:400}); },
    bot:async()=>{throw Error('sensitive failure');}});
  assert.deepEqual(result,{gmail:'HTTP 400',orders:'unavailable'});
});

test('Gmail readiness checks only the intended profile and does not read messages',async()=>{
  Object.assign(process.env,{GMAIL_CLIENT_ID:'fake',GMAIL_CLIENT_SECRET:'fake',GMAIL_REFRESH_TOKEN:'fake',GMAIL_MAILBOX:'local@example.test'});
  const checked=[];
  const fetcher=async(url,options)=>{
    checked.push(url);
    if(url==='https://oauth2.googleapis.com/token') return Response.json({access_token:'test-token'});
    assert.equal(url,'https://gmail.googleapis.com/gmail/v1/users/me/profile');
    assert.equal(options.headers.authorization,'Bearer test-token');
    return Response.json({emailAddress:'local@example.test',historyId:'1300'});
  };
  assert.equal(await checkMailbox(fetcher),true);
  assert.equal(checked.length,2);
  process.env.GMAIL_MAILBOX='different@example.test';
  await assert.rejects(checkMailbox(fetcher),/Unexpected Gmail profile/);
});
