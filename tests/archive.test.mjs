import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyExport } from '../server/daily-export.mjs';

const today = Date.parse('2026-12-30T00:00:00+05:30');
const order = {id:'example',reference:'demo',status:'pending',createdAt:today-400000,expiresAt:today-100000,source:'api',
  requestedPaise:100,payablePaise:100,customer:{name:'Test',email:'test@example.org',mobile:'+919999999999'}};

function fixture(orders = [order]) {
  const cursors = new Map();
  const deps = {
    clock: () => today + 7200000,
    transact: async (path, fn) => {
      assert.match(path, /^checkoutV2\/slots\/export-/);
      const value = fn(cursors.get(path));
      if (value !== undefined) cursors.set(path, value);
      return { changed:value !== undefined, value:cursors.get(path) };
    },
    read: async (op, args) => {
      assert.equal(op, 'page');
      assert.equal(args.bucket, 'orders');
      return orders.filter(o => o.id > args.after).slice(0,250).map(o => ['orders',o.id,1,o]);
    }
  };
  return { cursors, deps };
}

test('independent daily cursors catch up, include late confirmations and respect the IST boundary', async () => {
  const rows = [{...order,id:'a'}, {...order,id:'b',createdAt:today}];
  const { deps } = fixture(rows);
  const batches = [];
  const write = async list => batches.push(list.map(o=>o.id));
  await dailyExport('first',write,deps);
  await dailyExport('second',write,deps);
  await dailyExport('first',write,deps);
  rows[0].succeededAt = today + 1000;
  deps.clock = () => today + 86400000;
  await dailyExport('first',write,deps);
  rows[0].reportUpdatedAt = today + 86400001;
  deps.clock = () => today + 2 * 86400000;
  await dailyExport('first',write,deps);
  assert.deepEqual(batches,[['a'],['a'],['a','b'],['a']]);
});

test('a second worker cannot duplicate the export and pages resume without deleting source rows', async () => {
  const rows = Array.from({length:2503},(_,i)=>({...order,id:String(10000+i)}));
  const {deps} = fixture(rows);
  const seen = [];
  const write = async list => {
    const result = await dailyExport('test',write,deps);
    assert.equal(result.busy,true);
    seen.push(...list.map(o=>o.id));
  };
  assert.deepEqual(await dailyExport('test',write,deps),{count:2500,pending:true});
  assert.deepEqual(await dailyExport('test',write,deps),{count:3,pending:false});
  assert.deepEqual(seen,rows.map(o=>o.id));
});
