import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { orderTable } from '../server/dashboard-export.mjs';
import { supabaseStore } from '../server/storage.mjs';
import { orderTab, reportCredentials, reportDestination, reportRow, sheetClient, writeSheetOrders } from '../server/sheet-orders.mjs';

// Read back literal cells in bounded blocks. Google omits trailing empty cells.
async function readHistory(call, headers) {
  const { sheets } = await call('?fields=sheets(properties(title,gridProperties(rowCount)))');
  const result = new Map();
  for (const { properties: {title, gridProperties} } of sheets) {
    if (!/^Orders \d{4}-\d{2}$/.test(title)) continue;
    const count = gridProperties.rowCount;
    if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid report size');
    for (let from=1; from<=count; from+=750) {
      const query = new URLSearchParams({valueRenderOption:'UNFORMATTED_VALUE',
        ranges:"'" + title + "'!A" + from + ':P' + Math.min(from+749,count)});
      const {valueRanges} = await call('/values:batchGet?' + query);
      if (valueRanges?.length !== 1) throw Error('Incomplete report read');
      const rows = valueRanges[0].values || [];
      if (from === 1 && !isDeepStrictEqual(rows[0],headers)) throw Error('Unexpected report header');
      for (const row of rows.slice(from===1 ? 1 : 0)) {
        const id = row[4];
        if (!id || result.has(id)) throw Error('Invalid report IDs');
        result.set(id, {title,values:headers.map((_,i)=>row[i] ?? '')});
      }
    }
  }
  return result;
}

// Take the same lease as the daily job but never advance its watermark.
// A same-day pending payment can still be updated during the next scheduled run.
export async function reconcileHistory({env, client, db = supabaseStore(), clock = Date.now}) {
  const path = 'checkoutV2/slots/export-' + reportDestination(env.GOOGLE_SHEETS_FILE_ID.trim());
  const owner = randomUUID();
  const lease = await db.transaction(path, state => {
    if (state?.until > clock()) return;
    return {...state,owner,until:clock()+120000};
  });
  if (!lease.changed) return {busy:true};
  try {
    const orders = await db.get('checkoutV2/orders');
    for (const [id,order] of Object.entries(orders)) {
      if (id !== order?.id || !Number.isSafeInteger(order.createdAt)) throw Error('Invalid export record');
    }
    const now = clock();
    const {headers,rows} = orderTable(orders,now);
    const startRead = performance.now();
    const before = await readHistory(client,headers);
    const readMs = Math.round(performance.now() - startRead);
    const changes = [];
    let added = 0;
    const expected = new Map(before);
    for (const row of rows) {
      const id = row[4], order = orders[id];
      const prior = before.get(id);
      const entry = {title:orderTab(order.createdAt), values:reportRow(row)};
      if (prior && prior.title !== entry.title) throw Error('Unexpected order month');
      if (!prior) added++;
      if (!isDeepStrictEqual(entry,prior)) changes.push(order);
      expected.set(id,entry);
    }
    if (clock()+30000 >= lease.value.until) throw Error('Report lease expiring');
    let writeMs=0, writes=0;
    const writer = async (route,body)=>{
      if (clock()+10000 >= lease.value.until) throw Error('Report lease expiring');
      const started = performance.now();
      const result = await client(route,body);
      if (route === '/values:batchUpdate') {
        writeMs += performance.now()-started;
        writes++;
      }
      return result;
    };
    await writeSheetOrders(writer,changes,now);
    const verifyStart = performance.now();
    const after = await readHistory(client,headers);
    const verifyMs = Math.round(performance.now()-verifyStart);
    if (!isDeepStrictEqual(after,expected)) throw Error('Report readback mismatch');
    return {count:rows.length, added, updated:changes.length-added, preserved:after.size-rows.length,
      verified:after.size, readMs, writes, writeMs:Math.round(writeMs), verifyMs};
  } finally {
    await db.transaction(path,state=>{
      if (state?.owner !== owner) return;
      const {owner:unusedOwner,until:unusedUntil,...progress}=state;
      return progress;
    });
  }
}

// Never write provider error bodies, identities, credentials or customer values to logs.
export async function importHistory({env = process.env, client, sync = reconcileHistory, log = console.info} = {}) {
  try {
    const call = client || sheetClient(env.GOOGLE_SHEETS_FILE_ID.trim(), reportCredentials(env));
    const { sheets } = await call('?fields=sheets(properties(sheetId,title,gridProperties(frozenRowCount)))');
    const tab = sheets.find(s => /^Orders \d{4}-\d{2}$/.test(s.properties.title))?.properties;
    if (!tab || tab.gridProperties.frozenRowCount !== 1) throw Error('Missing prepared tab');
    await call(':batchUpdate', {requests:[{updateSheetProperties:{
      properties:{sheetId:tab.sheetId, gridProperties:{frozenRowCount:1}},
      fields:'gridProperties.frozenRowCount'
    }}]});
    log('Private history write verified');
    const result = await sync({env, client:call});
    if (result.busy) return log('Private history worker already running');
    const {count,added,updated,preserved,verified,readMs,writes,writeMs,verifyMs} = result;
    log('Private history import', JSON.stringify({rows:count,added,updated,preserved,verified,readMs,writes,writeMs,verifyMs}));
  } catch (error) {
    const reason = String(error?.message);
    const safe = /^(Invalid report account|Report account missing|Report API disabled|Report provider returned HTTP \d{3}|Missing prepared tab|Unexpected report header|Invalid export record|Incomplete report write|Report readback mismatch|Invalid report IDs|Unexpected order month|Report lease expiring)$/.test(reason);
    log('Private history import deferred', safe ? reason : 'Check report configuration');
  }
}
