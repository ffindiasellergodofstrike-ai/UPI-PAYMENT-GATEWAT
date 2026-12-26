import test from 'node:test';
import assert from 'node:assert/strict';
import { archive,deliver,eraseCopies } from '../server/archive.mjs';

const env={TELEGRAM_CHAT_ID:'12345',TELEGRAM_BOT_TOKEN:'123:'+'z'.repeat(35)};
const order={id:'example',reference:'demo',status:'pending',createdAt:1,expiresAt:2,source:'api',
  requestedPaise:100,payablePaise:100,customer:{name:'Test',email:'test@example.org',mobile:'+919999999999'}};

test('missing config, failed send, wrong destination and incomplete file cannot trigger deletion',async()=>{
  for (const mode of ['missing','failed','wrong','partial','ok']) {
    const steps=[];
    const call=async(op,{phase,manifest,messageId})=>{
      steps.push(phase);
      if (phase==='start') return {};
      if (phase==='select') return [order];
      if (phase==='sent') {
        assert.deepEqual(manifest,['example']);
        assert.equal(messageId,42);
        return [['orders','example']];
      }
    };
    const send=async(file,chat,token)=>deliver(file,chat,token,async(url,opts)=>{
      steps.push('upload');
      const doc=opts.body.get('document');
      assert.equal(file.data.subarray(0,2).toString(),'PK');
      return Response.json({ok:mode!=='failed',result:{message_id:42,chat:{type:'private',id:mode==='wrong'?333:12345},
        document:{file_id:'telegram',file_name:doc.name,file_size:mode==='partial'?1:doc.size}}});
    });
    const job=archive({env:mode==='missing'?{}:env,call,send,erase:async()=>steps.push('erase')});
    if (mode==='ok') {
      await job;
      assert.deepEqual(steps,['start','select','upload','sent','erase','ack','release']);
    } else {
      if (mode==='missing') await job; else await assert.rejects(job);
      assert.ok(!steps.includes('sent')&&!steps.includes('erase'));
    }
  }
});

test('resume only receipted Firebase deletions, including frozen paths, before exporting again',async()=>{
  const pending=[['orders','a'],['gatewayOrders','GWP1'],['outbox','event'],['idempotency','key']];
  const paths={};
  const call=async(op,{phase})=>phase==='start'?{pending}:phase==='select'?[]:true;
  await archive({call,env,erase:rows=>eraseCopies(rows,async(path,{index,method,data})=>{
    assert.equal(method,'PATCH');
    paths[index]=data;
  })});
  assert.deepEqual(paths[1],{'pending/a':null,'checkoutV2/orders/a':null,'checkoutV2/outbox/event':null,
    'checkoutV2/idempotency/key':null,'checkoutV2/gatewayOrders/GWP1':null});
  assert.deepEqual(paths[2],{'success/a':null});
  assert.deepEqual(paths[3],{'delivery/event':null});
  const steps=[];
  await assert.rejects(archive({env,call:async(op,args)=>{steps.push(args.phase);return call(op,args);},
    erase:async()=>{throw Error('offline');}}));
  assert.deepEqual(steps,['start','release']);
});
