import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { transaction } from '../server/database.mjs';

test('a bad observation cannot leak a partial update, and a conflict replays on fresh state', async t => {
  const before = {...process.env};
  t.after(() => {
    for (const key of ['FIREBASE_DATABASE_URL','FIREBASE_CLIENT_EMAIL','FIREBASE_PRIVATE_KEY']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  process.env.FIREBASE_DATABASE_URL = 'https://demo-local.firebaseio.com';
  process.env.FIREBASE_CLIENT_EMAIL = 'local@example.test';
  process.env.FIREBASE_PRIVATE_KEY = generateKeyPairSync('rsa',{modulusLength:2048}).privateKey
    .export({type:'pkcs8',format:'pem'});
  let puts = 0;
  t.mock.method(globalThis,'fetch',async (url,init) => {
    if (String(url)==='https://oauth2.googleapis.com/token') return Response.json({access_token:'mock'});
    assert.equal(url.origin,'https://demo-local.firebaseio.com');
    if (init.method==='GET') return Response.json({n:1},{headers:{etag:'v1'}});
    assert.equal(init.method,'PUT');
    assert.equal(init.headers['if-match'],'v'+(++puts));
    assert.deepEqual(JSON.parse(init.body),{n:puts===1?3:12});
    if (puts===1) return Response.json({n:10},{status:412,headers:{etag:'v2'}});
    return Response.json({n:12});
  });
  const run = mutate => transaction('checkoutV2',mutate,{observation:true});
  const add = draft => { draft.n++; return draft; };
  const results = await Promise.allSettled([
    run(add),run(draft => {draft.partial=true; throw Error('invalid');}),run(add)
  ]);
  assert.deepEqual(results.map(x=>x.status),['fulfilled','rejected','fulfilled']);
  assert.equal(results[1].reason.message,'invalid');
  assert.equal(results[2].value.value.n,12);
  assert.equal(puts,2);
});
