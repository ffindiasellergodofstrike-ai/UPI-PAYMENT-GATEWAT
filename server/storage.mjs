import { waitUntil } from '@vercel/functions';
import { send } from '@vercel/queue';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { firebaseConfig, request } from './database.mjs';

export function distributed() {
  const mode = process.env.GATEWAY_STORAGE_MODE || (process.env.VERCEL_ENV==='production' ? 'supabase' : 'firebase');
  if (!['firebase','supabase'].includes(mode)) throw new Error('Invalid storage mode');
  return mode === 'supabase';
}

function unavailable(reason = 'storage_unavailable', details = {}) {
  return Object.assign(new Error('Payment storage unavailable. Retry with the same order key.'), {status:503, reason, ...details});
}

export async function rpc(op, args = {}, timeoutMs = 8000) {
  let url;
  try { url = new URL(process.env.SUPABASE_URL); }
  catch { throw unavailable('supabase_config'); }
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key || url.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname) ||
      url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) throw unavailable('supabase_config');
  const headers = { apikey:key, 'content-type':'application/json' };
  if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key;
  const endpoint = {
    reserve: 'upi_gateway_reserve', reserveBatch: 'upi_gateway_reserve_batch',
    sheets: 'upi_sheet_handoff', botOrders: 'upi_bot_orders'
  }[op] ?? 'upi_gateway';
  const operation = endpoint === 'upi_gateway' ? { op, args }
    : op === 'sheets' ? args : { args };
  const signal = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetch(url.origin + '/rest/v1/rpc/' + endpoint, {
      method:'POST', headers, body:JSON.stringify(operation), redirect:'error', signal
    });
  } catch {
    throw unavailable(signal.aborted ? 'supabase_timeout' : 'supabase_network', { retryAfter: 1 });
  }
  let payload;
  try { payload = await res.json(); }
  catch { if (signal.aborted) throw unavailable('supabase_timeout', { retryAfter: 1 }); }
  if (!res.ok) {
    const upstreamCode = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(payload?.code || '') ? payload.code : undefined;
    const retryable = [429, 500, 502, 503, 504].includes(res.status);
    const hint = res.headers.get('retry-after');
    const retryAfter = retryable ? Math.min(3600, Math.max(1, Math.ceil(Number(hint) || (Date.parse(hint) - Date.now()) / 1000 || 1))) : undefined;
    throw unavailable('supabase_http', { httpStatus: res.status, upstreamCode, retryAfter, serverRetryAfter: Boolean(hint) });
  }
  if (payload === undefined) throw unavailable('supabase_response');
  return payload;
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

let projectionJob;
export function scheduleProjections() {
  const now = Date.now();
  const slot = Math.floor(now / 5000);
  if (projectionJob?.slot === slot) return projectionJob.task;
  const delaySeconds = Math.ceil(((slot + 1) * 5000 - now) / 1000) + 1;
  const task = send('gateway-storage-projections', { kind: 'dirty' }, {
    delaySeconds, retentionSeconds: 86400, idempotencyKey: 'storage-' + slot
  }).catch(error => {
    if (projectionJob?.slot === slot) projectionJob = undefined;
    throw error;
  });
  projectionJob = { slot, task };
  return task;
}

const reservationErrors = new Map([
  ['unauthorized', [401, 'Unauthorized']],
  ['inactive_site', [400, 'Choose an active website']],
  ['return_origin', [400, 'Return URL must use the registered website origin']],
  ['conflict', [409, 'Idempotency key already used with different input']],
  ['order_unavailable', [409, 'Order unavailable']]
]);

const split = path => path.replace(/^checkoutV2\//,'').split('/');
const rowKey = (bucket,id) => bucket + '/' + id;
function unpack(rows) {
  const state = {};
  for (const [bucket,k,,v] of rows) (state[bucket] ??= Object.create(null))[k]=v;
  return state;
}

// One queue per RPC transport. Only independent creates sharing a warm instance
// are grouped. No request waits for unrelated batches to finish.
export function reservationQueue(call) {
  let pending=[], timer;
  async function dispatch() {
    clearTimeout(timer);
    const group=pending;
    pending=[];
    try {
      const inputs=group.map(job=>job.input);
      const results=group.length===1 ? [await call('reserve',inputs[0],8000)]
        : await call('reserveBatch',inputs,8000);
      if (!Array.isArray(results) || results.length!==group.length) throw unavailable('supabase_response');
      group.forEach((job,i)=>job.resolve(results[i]));
    } catch(error) {
      for (const job of group) job.reject(error);
    }
  }
  return input=>new Promise((resolve,reject)=>{
    pending.push({input,resolve,reject});
    if (pending.length===1) timer=setTimeout(dispatch,6);
    if (pending.length===16) void dispatch();
  });
}

// Round up so a worker can never run before the orders in its batch are due.
export async function scheduleSheetHandoff(rows, publish = send, now = Date.now()) {
  if (!process.env.GOOGLE_SHEETS_FILE_ID?.trim()) return;
  const slots = new Set(rows.filter(([bucket]) => bucket === 'orders').map(([, , , order]) =>
    Math.ceil(Math.max(now, order.createdAt + 600_000) / 5000)));
  await Promise.all([...slots].map(slot => publish('daily-reports', { kind: 'handoff' }, {
    delaySeconds: Math.ceil((slot * 5000 - now) / 1000) + 1,
    retentionSeconds: 86400,
    idempotencyKey: 'sheet-handoff-' + slot
  })));
}

const queues=new WeakMap();
function enqueue(call,input) {
  if (!queues.has(call)) queues.set(call,reservationQueue(call));
  return queues.get(call)(input);
}

export function supabaseStore(call = rpc, background = defer, projectRow = mirror) {
  let verified;
  function projectChanges(rows) {
    if (!rows.length) return;
    if (process.env.VERCEL === '1') background(scheduleSheetHandoff(rows));
    background(process.env.VERCEL === '1' ? scheduleProjections() : flush(rows, call, projectRow));
  }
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
      projectChanges(rows);
    }
    return true;
  }

  async function reserveAtomic(input, timings) {
    const started = performance.now();
    let result;
    try {
      if (timings) timings.supabaseAttempts = 1;
      result = await enqueue(call,input);
    } catch (error) {
      // A lost response can follow a committed transaction. The exact request
      // identity must survive this replay, including the fingerprint and draft.
      const transient = error.retryAfter === 1 || ['40001','40P01','55P03','PGRST003'].includes(error.upstreamCode);
      if (!transient || error.httpStatus === 429 || error.serverRetryAfter) throw error;
      if (timings) {
        timings.supabaseAttempts = 2;
        timings.supabaseFirstFailure = error.reason;
        if (error.httpStatus) timings.supabaseFirstStatus = error.httpStatus;
      }
      await pause(180 + Math.random() * 420);
      result = await call('reserve', input, Math.max(1000, 12500 - Math.ceil(performance.now() - started)));
    }
    if (!result?.order) {
      const [status, message] = reservationErrors.get(result?.error) ?? [];
      if (status) throw Object.assign(new Error(message), { status, reason: result.error });
      const reason = result?.error === 'not_ready' ? 'storage_not_ready'
        : result?.error === 'site_changed' ? 'site_changed' : 'reservation_unavailable';
      throw unavailable(reason, { retryAfter: 1 });
    }
    if (result.created) projectChanges([['orders', result.order.id, result.revision, result.order]]);
    else if (process.env.VERCEL === '1') {
      background(scheduleProjections());
      background(scheduleSheetHandoff([['orders', result.order.id, result.revision, result.order]]));
    }
    return { order: result.order, created: result.created };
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

  async function drainProjections() {
    await ready();
    const report={processed:0,deferred:0,pending:false};
    const deadline=performance.now()+11000;
    do {
      const rows=await call('dirty');
      if (!rows.length) {
        report.pending = false;
        break;
      }
      const part=await flush(rows,call,projectRow);
      report.processed+=part.processed;
      report.deferred+=part.deferred;
      report.pending=part.deferred>0 || rows.length===100;
      if (part.deferred || rows.length<100) break;
    } while(performance.now()<deadline);
    return report;
  }

  return {
    transaction,
    reserveAtomic,
    botOrders: criteria => call('botOrders', criteria),
    async get(path) {
      const [b,k]=split(path);
      return k ? (await read([[b,k]]))[0]?.[3] ?? null : page(b);
    },
    async knownAlerts(ids) { return unpack(await read(ids.map(id=>['alerts',id]))).alerts || {}; },
    async outboxEvents(ids) { return (await read(ids.map(id=>['outbox',id]))).map(([,id,,event])=>[id,event]); },
    dueEvents:now=>page('outbox',now),
    async runProjectionWorker() {
      const path = 'checkoutV2/slots/projection-worker';
      const owner = randomUUID();
      const lease = await transaction(path, current => {
        if (current?.until > Date.now()) return;
        return { owner, until: Date.now() + 65000 };
      });
      if (!lease.changed) return { pending: true };
      try { return await drainProjections(); }
      finally { await transaction(path, current => (current?.owner === owner ? { until: 0 } : undefined)); }
    },
    async maintain() {
      const report=await drainProjections();
      background(heartbeat('maintenance',report));
      return report;
    }
  };
}
