import test from 'node:test';
import assert from 'node:assert/strict';
import { sheetClient, writeSheetOrders, syncOrders, reportCredentials } from '../server/sheet-orders.mjs';
import { importHistory } from '../scripts/import-history.mjs';
import { scheduleExports } from '../server/report-jobs.mjs';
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
    return {count:12,pending:true,privateField:'omitted'};
  }});
  assert.deepEqual(calls[1].requests[0].updateSheetProperties.properties,{sheetId:12,gridProperties:{frozenRowCount:1}});
  assert.deepEqual(logs,['Private history write verified','Private history import {"rows":12,"pending":true}']);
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

test('the two daily workers are independent and queue messages contain no order or account data',async t=>{
  const old = process.env.GOOGLE_SHEETS_FILE_ID;
  t.after(()=>{ if(old===undefined) delete process.env.GOOGLE_SHEETS_FILE_ID; else process.env.GOOGLE_SHEETS_FILE_ID=old; });
  process.env.GOOGLE_SHEETS_FILE_ID=file;
  const jobs=[];
  await scheduleExports(async(topic,msg)=>{assert.equal(topic,'daily-reports');jobs.push(msg);});
  assert.deepEqual(jobs,[{kind:'telegram'},{kind:'sheets'}]);
});
