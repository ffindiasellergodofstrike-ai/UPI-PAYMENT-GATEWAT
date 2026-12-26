import { waitUntil } from '@vercel/functions';
import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { firebaseConfig, request } from './database.mjs';

export function distributed() {
  const mode = process.env.GATEWAY_STORAGE_MODE || 'firebase';
  if (!['firebase','supabase'].includes(mode)) throw new Error('Invalid storage mode');
  return mode === 'supabase';
}

function unavailable() {
  return Object.assign(new Error('Payment storage unavailable. Retry with the same order key.'), {status:503});
}

export async function rpc(op, args = {}) {
  try {
    const url = new URL(process.env.SUPABASE_URL);
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!key || url.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) ||
        url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) throw unavailable();
    const headers = { apikey:key, 'content-type':'application/json' };
    if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key;
    const res = await fetch(url.origin + '/rest/v1/rpc/upi_gateway', {
      method:'POST', headers, body:JSON.stringify({op,args}), redirect:'error', signal:AbortSignal.timeout(8000)
    });
    if (!res.ok) throw unavailable();
    return await res.json();
  } catch { throw unavailable(); }
}

// Firebase stores recoverable views. Never infer a financial outcome from a
// projection. A late write must not replace a newer webhook lease or success.
async function project(index, path, data, rev) {
  for (let i=0;i<4;i++) {
    const prior = await request(path,{index,readTag:true});
    if (prior.value?.revision >= rev) return;
    if (!prior.etag) throw unavailable();
    const result = await request(path,{index,method:'PUT',etag:prior.etag,data:{revision:rev,...data}});
    if (!result.conflict) return;
  }
  throw unavailable();
}

async function mirror([bucket,id,revision,value]) {
  if (bucket==='orders') {
    if (value.status==='succeeded') {
      await project(2,'success/'+id,value,revision);
      await project(1,'pending/'+id,{status:'archived',expiresAt:value.expiresAt},revision);
    } else await project(1,'pending/'+id,value,revision);
  } else if (bucket==='outbox') {
    const { body, ...delivery } = value;
    await project(3,'delivery/'+id,{...delivery,orderId:body.payment.id},revision);
  }
}

// Bound fan-out across concurrent invocations sharing this process.
const waiters=[];
let writers=0;
async function writeOne(write,row) {
  if (writers>=20) await new Promise(resolve=>waiters.push(resolve));
  else writers++;
  try { await write(row); }
  finally {
    if (waiters.length) waiters.shift()();
    else writers--;
  }
}

export async function flush(rows, call = rpc, write = mirror) {
  const done = [];
  const queue = rows.slice();
  await Promise.all(Array.from({length:Math.min(8,queue.length)},async()=>{
    while (queue.length) {
      const row=queue.shift();
      try { await writeOne(write,row); done.push(row.slice(0,3)); }
      catch { console.warn('Firebase projection deferred',row[0]); }
    }
  }));
  if (done.length) await call('ack',done);
  return {processed: done.length, deferred: rows.length-done.length};
}

export async function storageHealth() {
  const checks = await Promise.allSettled([Promise.all([rpc('health'),rpc('probe')]), ...[1,2,3,4].map(async index=>{
    const root = firebaseConfig(index).url;
    const result = await request('health/storage',{index,method:'PUT',data:{checkedAt:Date.now()}});
    const read = await request('health/storage',{index});
    return result.value?.checkedAt && read.value?.checkedAt === result.value.checkedAt && root;
  })]);
  const roots = checks.slice(1).map(r=>r.value);
  return { supabase:checks[0].value?.[0].version===1 && checks[0].value?.[1]===true, migrated:checks[0].value?.[0].ready===true,
    firebase:roots.map(Boolean), distinct:roots.every(Boolean) && new Set(roots).size===4 };
}

export async function heartbeat(source, data={}) {
  await request('health/'+source,{index:4,method:'PUT',data:{...data,at:Date.now()}});
}

export function defer(task) {
  const safe = task.catch(()=>console.warn('Storage background task deferred'));
  if (process.env.VERCEL==='1') waitUntil(safe);
}

const split = path => path.replace(/^checkoutV2\//,'').split('/');
const rowKey = (bucket,id) => bucket + '/' + id;
function unpack(rows) {
  const state = {};
  for (const [bucket,k,,v] of rows) (state[bucket] ??= Object.create(null))[k]=v;
  return state;
}

export function supabaseStore(call = rpc, background = defer, projectRow = mirror) {
  let verified;
  async function ready() {
    verified ??= call('health').then(health=>{
      if (health?.version!==1 || !health.ready) throw unavailable();
    }).catch(error=>{ verified=undefined; throw error; });
    await verified;
  }
  async function read(keys) {
    await ready();
    return keys.length ? call('read',keys) : [];
  }
  async function page(bucket,due) {
    await ready();
    const records = {};
    let after='';
    for (;;) {
      const rows = await call('page',{bucket,after,due});
      for (const [,id,,v] of rows) records[id]=v;
      if (rows.length<250) return records;
      after = rows.at(-1)[1];
    }
  }

  async function commit(changes) {
    const result = await call('commit',changes);
    if (result===false) return false;
    if (result.length) {
      const values = new Map(changes.map(([b,k,,v])=>[rowKey(b,k),v]));
      const rows = result.map(([b,k,r])=>[b,k,r,values.get(rowKey(b,k))]);
      background(flush(rows,call,projectRow));
    }
    return true;
  }

  // Resolve GWP to order, then read only affected keys and site settings.
  // Include unchanged dependencies in the revision check for atomic validation.
  async function transaction(path, mutate, options={}) {
    const root = path==='checkoutV2';
    const [b,k]=split(path);
    if (root && !options.keys) throw unavailable();
    for (let attempt=0;attempt<8;attempt++) {
      const keys = root ? options.keys.slice() : [[b,k]];
      let rows = await read(keys);
      if (root) {
        const orderKeys = rows.filter(([name])=>name==='gatewayOrders').map(([,,,id])=>['orders',id]);
        keys.push(...orderKeys);
        rows.push(...await read(orderKeys));
        const siteKeys = rows.filter(([name,,,v])=>name==='orders' && v.siteId).map(([,,,v])=>['sites',v.siteId]);
        keys.push(...siteKeys);
        rows.push(...await read(siteKeys));
      }
      const state = unpack(rows);
      const current = root ? state : state[b]?.[k] ?? null;
      const next = mutate(structuredClone(current));
      if (next===undefined) return {changed:false,value:current};
      const result = root ? next : {[b]:{[k]:next}};
      const checks = new Map(keys.map(([name,id])=>[rowKey(name,id),[name,id,0]]));
      for (const [name,id,rev] of rows) checks.set(rowKey(name,id),[name,id,rev]);
      for (const [name,values] of Object.entries(result)) {
        for (const [id,v] of Object.entries(values)) {
          if (isDeepStrictEqual(state[name]?.[id],v)) continue;
          const key=rowKey(name,id);
          checks.set(key,[name,id,checks.get(key)?.[2] || 0,v]);
        }
      }
      if (await commit([...checks.values()])) return {changed:true,value:next};
      await pause(5+Math.random()*25);
    }
    throw unavailable();
  }

  return {
    transaction,
    async get(path) {
      const [b,k]=split(path);
      return k ? (await read([[b,k]]))[0]?.[3] ?? null : page(b);
    },
    async knownAlerts(ids) { return unpack(await read(ids.map(id=>['alerts',id]))).alerts || {}; },
    dueEvents:now=>page('outbox',now),
    async reserveAtomic(input, reserve) {
      for (let i=0;i<10;i++) {
        const keys=[['idempotency',input.key]];
        if (input.siteId) keys.push(['sites',input.siteId]);
        const rows=await read(keys);
        const state=unpack(rows);
        const site=rows.find(([b])=>b==='sites');
        const previous=state.idempotency?.[input.key];
        const {id}=reserve(state,{...input,gatewayNumber:(input.gatewayNumber+i)%100000000000000});
        if (previous) {
          const prior=await this.get('checkoutV2/orders/'+id);
          if (!prior || prior.account!==input.account) throw Object.assign(new Error('Order unavailable'),{status:409});
          return {order:prior,created:false};
        }
        const order=state.orders[id];
        const changes=[['idempotency',input.key,0,{...state.idempotency[input.key],createdAt:input.now}],
          ['orders',id,0,order],['gatewayOrders',order.gatewayReference,0,id]];
        if (site) changes.push(site.slice(0,3));
        if (await commit(changes)) return {order,created:true};
      }
      throw unavailable();
    },
    async maintain() {
      await ready();
      const report={processed:0,deferred:0};
      const deadline=performance.now()+11000;
      do {
        const rows=await call('dirty');
        if (!rows.length) break;
        const part=await flush(rows,call,projectRow);
        report.processed+=part.processed;
        report.deferred+=part.deferred;
        if (part.deferred || rows.length<100) break;
      } while(performance.now()<deadline);
      await call('prune');
      background(heartbeat('maintenance',report));
      return report;
    }
  };
}

// Temporary gate while replacing the legacy deployment. Only transition forward.
export async function allowTraffic() {
  if (process.env.VERCEL_ENV !== 'production' || distributed()) return;
  const rows=await rpc('read',[['migration','freeze'],['migration','ready']]);
  if (rows.some(r=>r[1]==='ready')) process.env.GATEWAY_STORAGE_MODE='supabase';
  else if (rows.length) throw unavailable();
}
