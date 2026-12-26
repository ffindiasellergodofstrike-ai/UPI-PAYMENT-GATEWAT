import test from 'node:test';
import assert from 'node:assert/strict';
import { reservationQueue,supabaseStore } from '../server/storage.mjs';

test('groups at most 16 requests and routes replies to the caller despite reversed completion',async()=>{
  const sizes=[];
  const enqueue=reservationQueue(async(op,input)=>{
    sizes.push(input.length);
    if(sizes.length===1) await new Promise(resolve=>setTimeout(resolve,25));
    return op==='reserveBatch'?input.map(x=>x.key):input.key;
  });
  const keys=Array.from({length:35},(_,i)=>35-i);
  assert.deepEqual(await Promise.all(keys.map(key=>enqueue({key}))),keys);
  assert.deepEqual(sizes,[16,16,3]);
});

test('rate limit and explicit backoff never trigger an immediate retry',async()=>{
  for(const error of [{httpStatus:429},{httpStatus:503,serverRetryAfter:true}]) {
    let calls=0;
    const db=supabaseStore(async()=>{calls++; throw Object.assign(new Error('busy'),{...error,retryAfter:1});});
    await assert.rejects(db.reserveAtomic({}),/busy/);
    assert.equal(calls,1);
  }
});
