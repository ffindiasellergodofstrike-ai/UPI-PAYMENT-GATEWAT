import { randomUUID } from 'node:crypto';
import { rpc, supabaseStore } from './storage.mjs';
import { JWT } from 'google-auth-library';
import { digest } from './payments.mjs';
import { orderTable } from './dashboard-export.mjs';
import { dailyExport } from './daily-export.mjs';

const scope = 'https://www.googleapis.com/auth/spreadsheets';
export const orderTab = ms => 'Orders ' + new Date(ms + 19800000).toISOString().slice(0, 7);
export const reportRow = row => row.map((value, i) => i===6 || i===7 ? Number(value) : value ?? '');
export const reportDestination = id => 'sheets-' + digest(id);

export function reportCredentials(env) {
  // The service identity needs Editor access only on the intended private file.
  const target = env.GOOGLE_SHEETS_ACCOUNT_EMAIL?.trim().toLowerCase();
  const prefixes = ['FIREBASE_', 'FIREBASE_2_', 'FIREBASE_3_', 'FIREBASE_4_'];
  const index = env.GOOGLE_SHEETS_ACCOUNT_INDEX?.trim() || '1';
  const prefix = target
    ? prefixes.find(p => env[p + 'CLIENT_EMAIL']?.trim().toLowerCase() === target)
    : /^[1-4]$/.test(index) && prefixes[Number(index)-1];
  if (!prefix) throw Error('Invalid report account');
  const email = env[prefix + 'CLIENT_EMAIL']?.trim();
  const key = env[prefix + 'PRIVATE_KEY']?.trim().replace(/\\n/g, '\n');
  if (!email || !key) throw Error('Report account missing');
  return new JWT({email, key, scopes:[scope]});
}

export function sheetClient(id, auth, fetcher = fetch) {
  if (!/^[a-zA-Z0-9_-]{20,120}$/.test(id)) throw Error('Invalid report destination');
  const root = 'https://sheets.googleapis.com/v4/spreadsheets/' + id;
  return async (path, body) => {
    const { token } = await auth.getAccessToken();
    if (!token) throw Error('Report authorization missing');
    const response = await fetcher(root + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(9000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) {
      if (response.status === 403) {
        const data = await response.json().catch(() => null);
        if (data?.error?.details?.some(d => d?.reason === 'SERVICE_DISABLED')) {
          throw Error('Report API disabled');
        }
      }
      throw Error('Report provider returned HTTP ' + response.status);
    }
    return response.json();
  };
}

function newTab(title, id, headers, rows) {
  const sheetId = id;
  const range = {sheetId, startRowIndex:0, endRowIndex:1, startColumnIndex:0, endColumnIndex:headers.length};
  return [
    {addSheet:{properties:{sheetId,title,gridProperties:{columnCount:headers.length,
      rowCount:Math.max(1000,rows+1), frozenRowCount:1}}}},
    {updateCells:{range, fields:'userEnteredValue,userEnteredFormat', rows:[{values:headers.map(label => ({
      userEnteredValue:{stringValue:label},
      userEnteredFormat:{backgroundColor:{red:0.14,green:0.21,blue:0.34},
        textFormat:{bold:true,foregroundColor:{red:1,green:1,blue:1}}}
    }))}]}},
    {updateDimensionProperties:{range:{sheetId,dimension:'COLUMNS',startIndex:0,endIndex:headers.length},
      properties:{pixelSize:170},fields:'pixelSize'}},
    {updateDimensionProperties:{range:{sheetId,dimension:'COLUMNS',startIndex:4,endIndex:5},
      properties:{pixelSize:315},fields:'pixelSize'}}
  ];
}

// Read only the report header and immutable order IDs. If a response was lost
// after writing, retrying the page updates the same rows instead of appending.
async function existingRows(call, title, headers) {
  const query = new URLSearchParams({valueRenderOption:'UNFORMATTED_VALUE'});
  query.append('ranges', "'" + title + "'!A1:P1");
  query.append('ranges', "'" + title + "'!E2:E");
  const { valueRanges } = await call('/values:batchGet?' + query);
  if (valueRanges?.length !== 2 || JSON.stringify(valueRanges[0].values?.[0]) !== JSON.stringify(headers)) {
    throw Error('Unexpected report header');
  }
  const positions = new Map();
  for (const [i, [key]] of (valueRanges[1].values || []).entries()) {
    if (!key || positions.has(key)) throw Error('Missing or duplicate order ID in report');
    positions.set(key, i + 2);
  }
  return positions;
}

async function writeMonth(call, props, title, table) {
  const { rows, headers } = table;
  let tab = props.find(p => p.title === title);
  let positions;
  if (!tab) {
    const id = props.reduce((n,p) => Math.max(n,p.sheetId),0) + 1;
    const { replies } = await call(':batchUpdate',{requests:newTab(title,id,headers,rows.length)});
    tab = replies?.[0]?.addSheet?.properties;
    if (tab?.title !== title) throw Error('Cannot confirm report tab');
    props.push(tab);
    positions = new Map();
  } else {
    positions = await existingRows(call,title,headers);
  }

  const updates = rows.map(row => {
    const key = row[4];
    if (!positions.has(key)) positions.set(key,positions.size + 2);
    // RAW string cells preserve phone prefixes, leading zeroes and formula-like text.
    return { n:positions.get(key), values:reportRow(row) };
  }).sort((a,b) => a.n - b.n);

  const extra = positions.size + 1 - tab.gridProperties.rowCount;
  if (extra > 0) {
    await call(':batchUpdate',{requests:[{appendDimension:{sheetId:tab.sheetId,dimension:'ROWS',length:extra}}]});
  }
  // Coalesce adjacent rows and keep individual requests below Google's recommended size.
  for (let i = 0; i < updates.length; i += 750) {
    const chunk = updates.slice(i,i+750);
    const data = [];
    let last = 0;
    for (const {n,values} of chunk) {
      if (n !== last+1) data.push({range:"'" + title + "'!A" + n,values:[]});
      data.at(-1).values.push(values);
      last = n;
    }
    const result = await call('/values:batchUpdate',{valueInputOption:'RAW',data});
    if (result.totalUpdatedRows !== chunk.length || result.totalUpdatedCells !== chunk.length * headers.length) {
      throw Error('Incomplete report write');
    }
  }
}

export async function writeSheetOrders(call, orders, now = Date.now()) {
  if (!orders.length) return;
  const groups = new Map(), ids = new Set();
  for (const order of orders) {
    if (!order.id || ids.has(order.id)) throw Error('Duplicate order in export');
    ids.add(order.id);
    const title = orderTab(order.createdAt);
    if (!groups.has(title)) groups.set(title,[]);
    groups.get(title).push(order);
  }
  const {sheets} = await call('?fields=sheets(properties(sheetId,title,gridProperties(rowCount)))');
  const tabs = sheets.map(s=>s.properties);
  for (const [title,group] of groups) {
    await writeMonth(call,tabs,title,orderTable(group,now));
  }
}

export async function syncOrders({env = process.env, client, ...deps} = {}) {
  const id = env.GOOGLE_SHEETS_FILE_ID?.trim();
  if (!id) return {configured:false};
  const call = client || sheetClient(id,reportCredentials(env));
  return dailyExport(reportDestination(id), orders => writeSheetOrders(call,orders), deps);
}

// Share the destination lease with the nightly export and full reconciliation.
export async function syncDueOrders({
  env = process.env, client, clock = Date.now, read = rpc, transact = supabaseStore().transaction
} = {}) {
  const id = env.GOOGLE_SHEETS_FILE_ID?.trim();
  if (!id) return { configured: false };
  const call = client || sheetClient(id, reportCredentials(env));
  const path = 'checkoutV2/slots/export-' + reportDestination(id);
  const owner = randomUUID();
  const now = clock();
  const lease = await transact(path, state => {
    if (state?.until > now) return;
    return { ...state, owner, until: now + 90_000 };
  });
  if (!lease.changed) return { busy: true };
  try {
    const rows = await read('sheets', { op: 'due' });
    const batch = rows.slice(0, 100);
    for (const [key, revision, order] of batch) {
      if (order?.id !== key || !Number.isSafeInteger(revision) || !Number.isSafeInteger(order.createdAt)) {
        throw Error('Invalid sheet handoff record');
      }
    }
    if (batch.length) {
      const deadline = now + 43_000;
      await writeSheetOrders((route, body) => {
        if (clock() >= deadline) throw Error('Sheet handoff deadline reached');
        return call(route, body);
      }, batch.map(row => row[2]), now);
      if (await read('sheets', { op: 'ack', args: batch.map(([key, revision]) => [key, revision]) }) !== true) {
        throw Error('Sheet acknowledgement failed');
      }
    }
    return { count: batch.length, pending: rows.length > batch.length };
  } finally {
    await transact(path, state => {
      if (state?.owner !== owner) return;
      const { owner: releasedOwner, until, ...progress } = state;
      return progress;
    });
  }
}
