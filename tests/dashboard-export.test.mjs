import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dashboardExport } from '../api/dashboard-export.js';
import { exportDates } from '../public/export-dates.js';
import { exportFile, exportOptions } from '../server/dashboard-export.mjs';
import { openSession, orderList } from '../server/dashboard.mjs';

const now = Date.parse('2026-04-01T00:00:00+05:30');
const buyer = { name: 'दीपक, "Dev"', mobile: '+919876543210', email: 'test@example.com' };
const order = (id, createdAt, customer = buyer) => ({
  id, reference: 'REF-' + id, customer, createdAt, expiresAt: createdAt + 300_000,
  requestedPaise: 55000, payablePaise: 55030, status: 'succeeded',
  confirmedReference: '001234567890', account: 'private-account', fingerprint: 'hidden-hash'
});
const csv = { report: 'orders', format: 'csv' };
const report = (records, options) => exportFile(records, exportOptions({ ...csv, ...options }), now);

test('trailing ranges include today in IST and clamp shorter months across year and leap boundaries', () => {
  assert.deepEqual(exportDates('7d', now), { from: '2026-03-26', to: '2026-04-01' });
  assert.deepEqual(exportDates('10d', now - 1), { from: '2026-03-22', to: '2026-03-31' });
  assert.deepEqual(exportDates('1m', now - 1), { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(exportDates('3m', Date.parse('2026-01-05')), { from: '2025-10-06', to: '2026-01-05' });
  assert.deepEqual(exportDates('1m', Date.parse('2024-03-29')), { from: '2024-03-01', to: '2024-03-29' });
});

test('custom dates use inclusive IST days, including the final millisecond', async () => {
  const day = 86_400_000;
  const records = [order('a', now - day - 1), order('b', now - day), order('c', now - 1), order('d', now)];
  const file = await report(records, { from: '2026-03-31', to: '2026-03-31' });
  assert.equal(file.count, 2);
  assert.equal(file.name, 'orders_2026-03-31_to_2026-03-31.csv');
  assert.match(file.data.toString(), /REF-c.*2026-03-31 23:59:59.*\r\n.*REF-b.*2026-03-31 00:00:00/);
  assert.doesNotMatch(file.data.toString(), /REF-[ad]/);
});

test('export includes every page, preserves null contacts and applies dashboard search and computed status', async () => {
  const orders = Array.from({ length: 19 }, (_, i) => order(String(i), now - i));
  orders.push({ ...order('old', now - 600_000, null), status: 'pending' });
  const source = structuredClone(orders);
  const list = orderList(orders, {}, now);
  assert.equal(list.pages, 2);
  assert.equal(list.orders.length, 15);
  assert.equal((await report(orders)).count, 20);
  assert.equal((await report(orders, { status: 'succeeded', search: 'TEST@Example.com' })).count, 19);
  const expired = await report(orders, { status: 'expired', search: 'ref-OLD' });
  assert.equal(expired.count, 1);
  assert.match(expired.data.toString(), /"","","","REF-old","old","expired"/);
  assert.deepEqual(orders, source);
});

test('customers use the newest selected details per mobile and skip orders without contacts', async () => {
  const orders = [order('a', now - 100, { ...buyer, name: 'Old' }), order('b', now),
    order('c', now, null), order('d', now - 10, { ...buyer, mobile: '+919999999999' })];
  const file = await report(orders, { report: 'customers' });
  assert.equal(file.count, 2);
  assert.match(file.data.toString(), /"दीपक, ""Dev""","\+919876543210","test@example.com","2"/);
  assert.doesNotMatch(file.data.toString(), /Old|REF-|001234567890/);
  await assert.rejects(report([orders[2]], { report: 'customers' }), { status: 404 });
});

test('CSV escapes quotes and formula prefixes, keeps paise and excludes private fields', async () => {
  const file = await report([order('x', now, { ...buyer, name: '=SUM(1,2)', email: '@test' })]);
  assert.equal(file.data.toString().charCodeAt(0), 0xfeff);
  assert.match(file.data.toString(), /"'=SUM\(1,2\)","\+919876543210","'@test"/);
  assert.match(file.data.toString(), /"550.00","550.30","001234567890"/);
  assert.doesNotMatch(file.data.toString(), /private-account|hidden-hash/);
});

test('a filtered plain-text report includes gateway order ID and website information', async () => {
  const siteId = 'a'.repeat(32);
  const records = [{ ...order('north', now), siteId, siteName: 'North Store', gatewayReference: 'GWP00000000000001' },
    { ...order('south', now), siteId: 'b'.repeat(32), siteName: 'South Store' }];
  const file = await report(records, { format: 'txt', website: siteId });
  assert.equal(file.count, 1);
  assert.equal(file.name, 'orders_all.txt');
  assert.match(file.data.toString(), /Gateway Order ID: GWP00000000000001\nWebsite: North Store/);
  assert.doesNotMatch(file.data.toString(), /South Store|private-account|hidden-hash/);
});

test('invalid, partial and reversed dates and invalid selectors fail with a client error', async () => {
  for (const options of [
    { report: 'raw' }, { format: 'html' }, { to: '2026-01-01' },
    { from: '2026-02-29', to: '2026-03-01' }, { from: '2026-02-20', to: '2026-02-19' },
    { from: ['2026-02-19'], to: '2026-02-20' }
  ]) assert.throws(() => exportOptions({ ...csv, ...options }), { status: 400 });
  await assert.rejects(report([], { status: 'paid' }), { status: 400 });
  await assert.rejects(report([], { search: 'x'.repeat(101) }), { status: 400 });
  await assert.rejects(report(null), { status: 404 });
});

test('only a same-origin merchant session can download, including while payments are paused', async () => {
  process.env.GATEWAY_ADMIN_KEY = 'test-only-dashboard-export-key-00001';
  process.env.GATEWAY_V2_ENABLED = 'false';
  let reads = 0;
  const handler = dashboardExport(async () => {
    reads++;
    return [order('one', now)];
  });
  const origin = 'https://gateway.example.test';
  let cookie;
  openSession({ setHeader: (_, value) => { cookie = value.split(';')[0]; } }, process.env.GATEWAY_ADMIN_KEY, Date.now());
  const request = (headers, method = 'POST', body = { ...csv, format: 'xlsx' }) => {
    const result = { headers: {} };
    return handler({ headers: { host: 'gateway.example.test', ...headers }, method, body }, {
      setHeader(key, value) { result.headers[key] = value; },
      status(code) { result.status = code; return this; },
      json(json) { return { ...result, json }; },
      send(data) { return { ...result, data }; }
    });
  };
  assert.equal((await request({ origin, cookie }, 'GET')).status, 405);
  assert.equal((await request({ origin })).status, 401);
  assert.equal((await request({ cookie, origin: 'https://other.example.test' })).status, 403);
  assert.equal((await request({ origin, cookie }, 'POST', {})).status, 400);
  assert.equal(reads, 0);
  const result = await request({ origin, cookie });
  assert.equal(result.status, 200);
  assert.equal(result.headers['cache-control'], 'private, no-store');
  assert.equal(result.headers['content-disposition'], 'attachment; filename="orders_all.xlsx"');
  assert.equal(result.headers['x-export-count'], '1');
  assert.match(result.headers['content-type'], /spreadsheetml.sheet/);
  assert.equal(result.data.subarray(0, 4).toString('hex'), '504b0304');
  assert.equal(reads, 1);
});
