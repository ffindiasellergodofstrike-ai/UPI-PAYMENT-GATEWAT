import { createSign } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const BATCH_LIMIT = 24;
const ALERT_BATCH_LIMIT = 250;
const CONFLICT_LIMIT = 20;
const CONFLICT_BUDGET_MS = 15_000;
const writeQueues = new Map();
const tokens = new Map();

export function firebaseConfig(index = 1) {
  const prefix = index === 1 ? 'FIREBASE_' : 'FIREBASE_' + index + '_';
  const url = new URL(process.env[prefix + 'DATABASE_URL']?.trim() || 'https://invalid.invalid');
  if (url.protocol !== 'https:' ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.(firebaseio\.com|firebasedatabase\.app)$/.test(url.hostname) ||
      url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Invalid database URL');
  }
  const email = process.env[prefix + 'CLIENT_EMAIL']?.trim();
  const key = process.env[prefix + 'PRIVATE_KEY']?.trim()?.replace(/\\n/g, '\n');
  if (!email || !key) throw Error('Database credentials missing');
  return { url: url.origin, email, key };
}

export function dbConfigured() {
  try { firebaseConfig(); return true; } catch { return false; }
}

async function refreshToken({email, key}) {
  const now = Math.floor(Date.now() / 1000);
  const enc = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const claim = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: email, scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  });
  const sig = createSign('RSA-SHA256').update(claim).sign(key).toString('base64url');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: claim + '.' + sig }),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw Error('Database authentication failed');
  const result = await response.json();
  if (!result.access_token) throw Error('Database token missing');
  return { value: result.access_token, expires: Date.now() + Number(result.expires_in || 3600) * 1000 };
}

async function token(index) {
  const config = firebaseConfig(index);
  const cached = tokens.get(index);
  if (cached?.expires > Date.now() + 60000) return cached.value;
  if (cached?.refreshing) return cached.refreshing;
  const refreshing = refreshToken(config).then(result => {
    tokens.set(index, result);
    return result.value;
  }).catch(error => { tokens.delete(index); throw error; });
  tokens.set(index, { refreshing });
  return refreshing;
}

export async function request(path, { index = 1, method = 'GET', data, etag, query, readTag = false } = {}) {
  if (!(path==='' && method==='PATCH') && !/^[a-zA-Z0-9_/-]+$/.test(path)) throw Error('Invalid database path');
  const { url } = firebaseConfig(index);
  const endpoint = new URL(url + '/upigateway' + (path ? '/' + path : '') + '.json');
  for (const [key, value] of Object.entries(query || {})) endpoint.searchParams.set(key, String(value));
  const headers = { Authorization: 'Bearer ' + await token(index), 'Content-Type': 'application/json' };
  if (readTag) headers['X-Firebase-ETag'] = 'true';
  if (etag) headers['if-match'] = etag;
  if (method === 'PUT' && path !== 'checkoutV2') await paceChildWrite();
  const response = await fetch(endpoint, {
    method, headers, redirect: 'error', body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(8000)
  });
  const tag = response.headers.get('etag');
  if (response.status === 412) {
    return { conflict: true, etag: tag, value: tag ? await response.json() : undefined };
  }
  if (!response.ok) throw Error('Database request failed');
  return { value: await response.json(), etag: tag };
}

// Share concurrent reads of the same website only while the network request
// is in flight. No credential or enabled-state cache survives the response.
const siteReads = new Map();
export async function get(path, query) {
  if (!query && /^checkoutV2\/sites\/[a-f0-9]{32}$/.test(path)) {
    if (!siteReads.has(path)) {
      siteReads.set(path, request(path).then(r => r.value).finally(() => siteReads.delete(path)));
    }
    return siteReads.get(path);
  }
  return (await request(path, { query })).value;
}

// Smooth bursts from this instance. Leave room for ledger confirmations
// and maintenance writes. Separate instances have separate clocks.
const childWrites = [];
async function paceChildWrite() {
  for (;;) {
    const now = performance.now();
    while (childWrites.length && childWrites[0] <= now - 100) childWrites.shift();
    if (childWrites.length < 80) {
      childWrites.push(now);
      return;
    }
    await pause(Math.max(1, Math.ceil(childWrites[0] + 100 - now)));
  }
}

// Firebase REST null_etag creates a single absent child atomically. Never
// retry a write without the precondition, even after a lost response.
export async function insert(path, data) {
  const r = await request(path, { method: 'PUT', data, etag: 'null_etag' });
  if (!r.conflict) return { changed: true, value: data };
  const value = r.value ?? await get(path);
  if (value == null) throw Object.assign(Error('Reservation changed. Retry with the same key.'), { status: 503 });
  return { changed: false, value };
}

export function transaction(path, mutate, { immutable = false, observation = false } = {}) {
  return new Promise((resolve, reject) => {
    const operation = { mutate, immutable, observation, resolve, reject };
    const pending = writeQueues.get(path);
    if (pending) {
      pending.push(operation);
      return;
    }
    const queue = [operation];
    writeQueues.set(path, queue);
    // Concurrent requests on this instance can share one optimistic write.
    setTimeout(() => void drain(path, queue), 5);
  });
}

async function drain(path, queue) {
  try {
    while (queue.length) {
      // Only bank observations consume a final, shared snapshot. Other
      // callers require their intermediate results (e.g. webhook leases).
      let count = 0;
      while (count < ALERT_BATCH_LIMIT && queue[count]?.observation) count++;
      const batch = queue.splice(0, count || BATCH_LIMIT);
      try {
        const outcomes = await commit(path, batch);
        batch.forEach((operation, index) => {
          const outcome = outcomes[index];
          if (outcome.error) operation.reject(outcome.error);
          else operation.resolve(outcome);
        });
      } catch (error) {
        batch.forEach(operation => operation.reject(error));
      }
    }
  } finally {
    writeQueues.delete(path);
  }
}

async function commit(path, batch) {
  const deadline = performance.now() + CONFLICT_BUDGET_MS;
  let snapshot = await request(path, { readTag: true });
  for (let attempt = 0; attempt < CONFLICT_LIMIT; attempt++) {
    if (!snapshot.etag) throw Error('Database concurrency check missing');
    let value = snapshot.value;
    let changed = false;
    let outcomes;
    if (batch.length > 1 && batch.every(operation => operation.observation)) {
      // Copy the ledger once. Each observer reads only its own immutable
      // audit record after commit. Discard the entire draft on exceptions.
      try {
        const draft = structuredClone(value ?? {});
        outcomes = batch.map(operation => {
          const next = operation.mutate(draft);
          if (next !== undefined) changed = true;
          return { changed: next !== undefined, value: draft };
        });
        value = draft;
      } catch {
        changed = false;
        // Isolate a bad event using the ordinary per-operation copies.
      }
    }
    outcomes ??= batch.map(operation => {
      try {
        const next = operation.mutate(batch.length === 1 || operation.immutable ? value : structuredClone(value));
        if (next === undefined) return { changed: false, value };
        value = next;
        changed = true;
        return { changed: true, value };
      } catch (error) {
        return { error };
      }
    });
    if (!changed) return outcomes;
    const write = await request(path, { method: 'PUT', data: value, etag: snapshot.etag });
    if (!write.conflict) return outcomes;
    if (performance.now() >= deadline) break;
    if (attempt + 1 === CONFLICT_LIMIT) break;
    // Retry once immediately with the 412 snapshot. After backing off,
    // fetch a fresh ETag so we don't keep submitting stale writes.
    if (attempt === 0 && write.etag) {
      snapshot = write;
      continue;
    }
    await pause(Math.floor(Math.random() * Math.min(40 * 2 ** attempt, 1200)));
    if (performance.now() >= deadline) break;
    snapshot = await request(path, { readTag: true });
  }
  throw Object.assign(Error('Gateway is busy. Retry with the same request ID.'), { status: 503 });
}
