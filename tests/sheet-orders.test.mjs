import test from 'node:test';
import assert from 'node:assert/strict';
import { sheetClient, writeSheetOrders, syncOrders, syncDueOrders, reportCredentials } from '../server/sheet-orders.mjs';
import { importHistory, reconcileHistory } from '../scripts/import-history.mjs';
import { scheduleExports, runReport } from '../server/report-jobs.mjs';
import { scheduleSheetHandoff } from '../server/storage.mjs';
import { orderTable } from '../server/dashboard-export.mjs';

const instant = Date.parse('2026-12-01T00:00:00+05:30');
const example = {
  id:'one', gatewayReference:'GWP12345678901234',reference:'=not-a-formula',
  status:'pending',source:'api',createdAt:instant,expiresAt:instant+300000,
  customer:{name:'Test',mobile:'+910000000001',email:'test@example.org'},
  payablePaise:39937,requestedPaise:39937
};
const file = 'mockspreadsheetONLY123456789';
const paid = {...example, status:'succeeded',succeededAt:instant+30000,
  verification:'gmail_notification',confirmedReference:'000000001234'};

test('the shared identity must match exactly, regardless of the default project',()=>{
  const env = {FIREBASE_CLIENT_EMAIL:'other@example.org',FIREBASE_PRIVATE_KEY:'one',
    FIREBASE_3_CLIENT_EMAIL:'worker@example.org',FIREBASE_3_PRIVATE_KEY:'three',
    GOOGLE_SHEETS_ACCOUNT_EMAIL:' worker@example.org '};
  assert.equal(reportCredentials(env).email,'worker@example.org');
  assert.equal(reportCredentials(env).key,'three');
  assert.equal(reportCredentials({...env,GOOGLE_SHEETS_ACCOUNT_EMAIL:''}).key,'one');
  assert.throws(()=>reportCredentials({...env,GOOGLE_SHEETS_ACCOUNT_EMAIL:'wrong@example.org'}),/Invalid report account/);
});

test('first run verifies the existing header setting before syncing and logs only counts',async()=>{
  const logs = [], calls = [];
  const client = async (path,body) => {
    calls.push(body);
    return {sheets:[{properties:{sheetId:12,title:'Orders 2026-12',gridProperties:{frozenRowCount:1}}}]};
  };
  await importHistory({client,log:(...args)=>logs.push(args.join(' ')),sync:async opts=>{
    assert.equal(opts.client,client);
    return {count:12,verified:12,privateField:'omitted'};
  }});
  assert.deepEqual(calls[1].requests[0].updateSheetProperties.properties,{sheetId:12,gridProperties:{frozenRowCount:1}});
  assert.deepEqual(logs,['Private history write verified','Private history import {"rows":12,"verified":12}']);
});

test('disabled API and unexpected auth failures never leak response bodies or start an import', async()=>{
  const logs = [];
  const denied = sheetClient(file,{getAccessToken:async()=>({token:'test-only'})},async()=>
    Response.json({error:{details:[{reason:'SERVICE_DISABLED'}],message:'private'}},{status:403}));
  let calls = 0;
  for (const client of [denied,async()=>{throw Error('private')}]) {
    await importHistory({client,log:(...args)=>logs.push(args.join(' ')),sync:async()=>{calls++}});
  }
  assert.equal(calls,0);
  assert.deepEqual(logs,['Private history import deferred Report API disabled',
    'Private history import deferred Check report configuration']);
});

function workbook() {
  const tabs = new Map(), writes = [];
  const call = async (path,body) => {
    if (path.startsWith('?fields=')) return {sheets:[...tabs.values()].map(({properties})=>({properties}))};
    if (path === ':batchUpdate') {
      const {requests} = body;
      if (requests[0].appendDimension) {
        const {sheetId,length} = requests[0].appendDimension;
        const match = [...tabs.values()].find(t=>t.properties.sheetId===sheetId);
        match.properties.gridProperties.rowCount += length;
        return {replies:[{}]};
      }
      const {properties} = requests[0].addSheet;
      assert.ok(!tabs.has(properties.title));
      const headers = requests[1].updateCells.rows[0].values.map(c=>c.userEnteredValue.stringValue);
      tabs.set(properties.title,{properties,rows:[headers]});
      return {replies:[{addSheet:{properties}}]};
    }
    if (path.startsWith('/values:batchGet?')) {
      const ranges = new URLSearchParams(path.split('?')[1]).getAll('ranges');
      const title = ranges[0].split("'")[1];
      const {rows} = tabs.get(title);
      if (ranges.length===1) {
        const [,start,end]=/!A(\d+):P(\d+)/.exec(ranges[0]);
        const values=rows.slice(Number(start)-1,Number(end)).map(row=>{
          const copy=row.slice();
          while (copy.at(-1)==='') copy.pop();
          return copy;
        });
        return {valueRanges:[{values}]};
      }
      assert.equal(ranges[1], "'" +title+ "'!E2:E");
      return {valueRanges:[{values:[rows[0]]},{values:rows.slice(1).map(r=>[r[4]])}]};
    }
    assert.equal(path,'/values:batchUpdate');
    assert.equal(body.valueInputOption,'RAW');
    let totalUpdatedRows = 0;
    for (const {range,values} of body.data) {
      const [,title,start] = /^'(.+)'!A(\d+)$/.exec(range);
      const tab = tabs.get(title);
      assert.ok(Number(start)+values.length-1 <= tab.properties.gridProperties.rowCount);
      for (const [i,row] of values.entries()) {
        assert.equal(row.length,16);
        tab.rows[Number(start)-1+i] = row;
        totalUpdatedRows++;
      }
    }
    writes.push(totalUpdatedRows);
    return {totalUpdatedRows,totalUpdatedCells:16*totalUpdatedRows};
  };
  return {tabs,call,writes};
}

test('private report uses IST months, exact text IDs, numeric INR and replaces the right status', async()=>{
  const {call,tabs} = workbook();
  const nov = {...example,id:'other',createdAt:instant-1};
  await writeSheetOrders(call,[example,nov],instant+600000);
  const dec = tabs.get('Orders 2026-12');
  assert.equal(tabs.get('Orders 2026-11').rows.length,2);
  assert.deepEqual(dec.rows[0],orderTable([example],instant).headers);
  assert.equal(dec.rows[1][5],'expired');
  await writeSheetOrders(call,[paid]);
  await writeSheetOrders(call,[paid]);
  assert.equal(dec.rows.length,2);
  const row = dec.rows[1];
  assert.equal(row[1],example.customer.mobile);
  assert.equal(row[3],example.reference);
  assert.equal(row[5],'succeeded');
  assert.equal(row[7],399.37);
  assert.equal(row[8],'000000001234');
  assert.equal(row[14],paid.gatewayReference);
  assert.deepEqual(row.map(v=>typeof v).filter(t=>t==='number'),['number','number']);
});

test('batches grow the grid and avoid duplicate rows on retry following lost reply',async()=>{
  const {call,tabs,writes} = workbook();
  const rows = Array.from({length:1503},(_,i)=>({...example,id:'order-'+i}));
  await writeSheetOrders(call,[rows[0]]);
  await assert.rejects(writeSheetOrders(async(path,body)=>{
    const reply=await call(path,body);
    if (path==='/values:batchUpdate') throw Error('response lost');
    return reply;
  },rows),/lost/);
  await writeSheetOrders(call,rows);
  const stored=tabs.get('Orders 2026-12').rows.slice(1);
  assert.equal(stored.length,rows.length);
  assert.equal(new Set(stored.map(r=>r[4])).size,rows.length);
  assert.ok(writes.every(n=>n<=750));
});

test('conflicting headers, ambiguous IDs and partial receipts stop the export',async()=>{
  const {call,tabs} = workbook();
  await writeSheetOrders(call,[paid]);
  const {rows} = tabs.get('Orders 2026-12');
  await assert.rejects(writeSheetOrders(async(path,body)=>{
    if (path==='/values:batchUpdate') return {totalUpdatedRows:1,totalUpdatedCells:1};
    return call(path,body);
  },[paid]),/Incomplete/);
  rows.push(rows[1]);
  await assert.rejects(writeSheetOrders(call,[example]),/duplicate/);
  rows[0][4]='Other';
  await assert.rejects(writeSheetOrders(call,[example]),/header/);
});

test('Google permission failure keeps the cursor retryable and private',async()=>{
  const {call,tabs} = workbook();
  const env={GOOGLE_SHEETS_FILE_ID:file};
  const meta=new Map();
  const deps={env,clock:()=>instant+86400000,read:async()=>[['orders',paid.id,1,paid]],
    transact:async(path,fn)=>{
      assert.ok(!path.includes(file));
      const value=fn(meta.get(path));
      if (value!==undefined) meta.set(path,value);
      return {changed:value!==undefined,value:meta.get(path)};
    }};
  const denied = sheetClient(file,{getAccessToken:async()=>({token:'test-only'})},async(url,opts)=>{
    assert.ok(url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/'+file+'?'));
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Authorization,'Bearer test-only');
    return new Response('private backend detail',{status:403});
  });
  await assert.rejects(syncOrders({...deps,client:denied}),{message:'Report provider returned HTTP 403'});
  assert.equal([...meta.values()][0].completed,0);
  await syncOrders({...deps,client:call});
  assert.equal(tabs.get('Orders 2026-12').rows.length,2);
  assert.equal([...meta.values()][0].completed,instant+86400000);
  assert.throws(()=>sheetClient('https://example.org/other',{}));
  assert.deepEqual(await syncOrders({env:{}}),{configured:false});
});

test('nightly spreadsheet jobs are scheduled and retired deliveries are ignored',async t=>{
  const old = process.env.GOOGLE_SHEETS_FILE_ID;
  t.after(()=>{ if(old===undefined) delete process.env.GOOGLE_SHEETS_FILE_ID; else process.env.GOOGLE_SHEETS_FILE_ID=old; });
  process.env.GOOGLE_SHEETS_FILE_ID=file;
  const jobs=[];
  await scheduleExports(async(topic,msg)=>{assert.equal(topic,'daily-reports');jobs.push(msg);});
  assert.deepEqual(jobs, [{ kind: 'sheets' }, { kind: 'handoff' }]);
  const unexpected=async()=>assert.fail('obsolete job published');
  await runReport({kind:'telegram'},unexpected);
  delete process.env.GOOGLE_SHEETS_FILE_ID;
  await scheduleExports(unexpected);
});

test('sheet wakeup batches orders without scheduling before the ten-minute mark', async t => {
  const old = process.env.GOOGLE_SHEETS_FILE_ID;
  t.after(() => {
    if (old === undefined) delete process.env.GOOGLE_SHEETS_FILE_ID;
    else process.env.GOOGLE_SHEETS_FILE_ID = old;
  });
  process.env.GOOGLE_SHEETS_FILE_ID = file;
  const time = instant + 200;
  const rows = [
    ['orders', example.id, 1, { ...example, createdAt: time - 10 }],
    ['orders', 'another', 1, { ...example, createdAt: time }],
    ['outbox', 'event', 1, {}]
  ];
  const jobs = [];
  await scheduleSheetHandoff(rows, (...args) => jobs.push(args), time);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0][0], 'daily-reports');
  assert.equal(jobs[0][1].kind, 'handoff');
  assert.ok(jobs[0][2].delaySeconds >= 600 && jobs[0][2].delaySeconds <= 606);
});

test('handoff retries a lost reply without creating a second row and keeps nightly progress', async () => {
  const { call, tabs } = workbook();
  const deps = snapshot({});
  const acknowledged = [];
  let order = example;
  let revision = 1;
  const read = async (op, input) => {
    assert.equal(op, 'sheets');
    if (input.op === 'due') return [[order.id, revision, order]];
    assert.equal(input.op, 'ack');
    acknowledged.push(input.args);
    return true;
  };
  const options = { ...deps, clock: () => instant + 600000, transact: deps.db.transaction, read };
  await assert.rejects(syncDueOrders({ ...options, client: async (route, body) => {
    const response = await call(route, body);
    if (route === '/values:batchUpdate') throw Error('Lost response');
    return response;
  } }), /Lost response/);
  assert.deepEqual(acknowledged, []);
  order = paid;
  revision = 2;
  assert.deepEqual(await syncDueOrders({ ...options, client: call }), { count: 1, pending: false });
  assert.deepEqual(acknowledged, [[[order.id, 2]]]);
  assert.equal(tabs.get('Orders 2026-12').rows.length, 2);
  assert.equal(tabs.get('Orders 2026-12').rows[1][5], 'succeeded');
  assert.deepEqual(deps.state(), { completed: instant });
});

function snapshot(orders) {
  let state={completed:instant};
  const db={
    get:async path=>{
      assert.equal(path,'checkoutV2/orders');
      return structuredClone(orders);
    },
    transaction:async(path,fn)=>{
      assert.match(path,/^checkoutV2\/slots\/export-sheets-[0-9a-f]{64}$/);
      const next=fn(structuredClone(state));
      if(next!==undefined)state=next;
      return {changed:next!==undefined,value:state};
    }
  };
  return {db,clock:()=>instant+400000,env:{GOOGLE_SHEETS_FILE_ID:file},state:()=>state};
}

test('full reconciliation includes today, updates status, preserves unrelated rows and leaves daily progress alone',async()=>{
  const {call,tabs,writes}=workbook();
  const earlier={...example,id:'earlier',createdAt:instant-900000,expiresAt:instant-600000};
  const old={...example,id:'only-in-file'};
  await writeSheetOrders(call,[earlier,example,old],instant+1);
  const current={...example,id:'new',createdAt:instant+350000,expiresAt:instant+650000};
  const orders={earlier,one:paid,new:current};
  const deps=snapshot(orders);
  const original=structuredClone(orders);
  const merge=()=>reconcileHistory({...deps,client:call});
  const first=await merge();
  assert.deepEqual([first.count,first.added,first.updated,first.verified,first.preserved,first.writes],[3,1,1,4,1,1]);
  const dec = tabs.get('Orders 2026-12').rows.slice(1);
  assert.equal(dec.find(r=>r[4]==='one')[5],'succeeded');
  assert.equal(dec.find(r=>r[4]==='new')[5],'pending');
  assert.equal(dec.filter(r=>r[4]==='only-in-file').length,1);
  assert.equal(writes.at(-1),2);
  assert.equal((await merge()).writes,0);
  assert.deepEqual(orders, original);
  assert.deepEqual(deps.state(),{completed:instant});
  let daily=[];
  const read=async()=>Object.entries(orders).map(([key,o])=>['orders',key,1,o]);
  await syncOrders({...deps,clock:()=>instant+86400000,transact:deps.db.transaction,read,client:async(path,body)=>{
    if(path==='/values:batchUpdate')daily.push(...body.data.flatMap(d=>d.values));
    return call(path,body);
  }});
  assert.equal(daily.find(r=>r[4]==='new')[5],'expired');
  assert.equal(tabs.get('Orders 2026-12').rows.length,4);
});

test('readback catches a wrong value, a concurrent merge is blocked and a retry is safe',async()=>{
  const {call,tabs}=workbook();
  const deps=snapshot({one:paid});
  const client=async(path,body)=>{
    const response=await call(path,body);
    if(path==='/values:batchUpdate') {
      assert.deepEqual(await reconcileHistory({...deps,client:call}),{busy:true});
      tabs.get('Orders 2026-12').rows[1][7]=999;
    }
    return response;
  };
  await assert.rejects(reconcileHistory({...deps,client}),/readback mismatch/);
  assert.deepEqual(deps.state(),{completed:instant});
  assert.equal((await reconcileHistory({...deps,client:call})).updated,1);
  assert.equal(tabs.get('Orders 2026-12').rows.length,2);
});

test('full reconciliation reads beyond a single block and fails closed on duplicated IDs',async()=>{
  const {call,tabs}=workbook();
  const orders=Object.fromEntries(Array.from({length:1503},(_,i)=>['key-'+i,{...paid,id:'key-'+i}]));
  const deps=snapshot(orders);
  assert.equal((await reconcileHistory({...deps,client:call})).verified,1503);
  const rows=tabs.get('Orders 2026-12').rows;
  rows.at(-1)[4]=rows[1][4];
  await assert.rejects(reconcileHistory({...deps,client:call}),/Invalid report IDs/);
  assert.deepEqual(deps.state(),{completed:instant});
});
