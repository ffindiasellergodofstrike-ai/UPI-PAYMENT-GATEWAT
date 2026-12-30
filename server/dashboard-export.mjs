import writeExcelFile from 'write-excel-file/node';
import { matchingOrders } from './dashboard.mjs';
import { problem } from './payments.mjs';

const DAY = 86_400_000;
const IST = 330 * 60_000;
const timestamp = ms => ms == null ? '' : new Date(ms + IST).toISOString().slice(0, 19).replace('T', ' ');

function midnight(date) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const ms = Date.parse(date + 'T00:00:00+05:30');
    if (Number.isFinite(ms) && timestamp(ms).startsWith(date)) return ms;
  }
  throw problem(400, 'Choose valid start and end dates.');
}

export function exportOptions(body) {
  if (!['customers', 'orders'].includes(body?.report) || !['xlsx', 'csv', 'txt'].includes(body.format)) {
    throw problem(400, 'Choose a report and file format.');
  }
  const { report, format, from, to, status, search, website } = body;
  const all = from === undefined && to === undefined;
  const start = all ? -Infinity : midnight(from);
  const end = all ? Infinity : midnight(to) + DAY;
  if (start >= end) throw problem(400, 'Start date must be on or before end date.');
  const range = all ? 'all' : from + '_to_' + to;
  return { report, format, start, end, status, search, website, name: report + '_' + range + '.' + format };
}

const contact = customer => [customer?.name ?? '', customer?.mobile ?? '', customer?.email ?? ''];
const customerHeaders = ['Name', 'Mobile', 'Email'];
const customerWidths = [26, 20, 36];

function customers(orders) {
  // The dashboard sorts newest first. Keep the latest contact per mobile in this selection.
  const rows = new Map();
  for (const { customer, createdAt } of orders) {
    if (!customer?.mobile) continue;
    const existing = rows.get(customer.mobile);
    if (existing) existing[3]++;
    else rows.set(customer.mobile, [...contact(customer), 1, timestamp(createdAt)]);
  }
  return {
    headers: [...customerHeaders, 'Orders', 'Last order (IST)'],
    widths: [...customerWidths, 12, 24],
    rows: [...rows.values()]
  };
}

function orderDetails(orders) {
  return {
    headers: [...customerHeaders, 'Reference', 'Order ID', 'Status', 'Requested (INR)', 'Payable (INR)',
      'UTR', 'Source', 'Created (IST)', 'Paid (IST)', 'Verification', 'Review reason', 'Gateway Order ID', 'Website'],
    widths: [...customerWidths, 24, 40, 15, 19, 18, 18, 16, 24, 24, 25, 25, 24, 24],
    rows: orders.map(order => [
      ...contact(order.customer), order.reference, order.id, order.status,
      order.requestedAmount, order.payableAmount, order.utr ?? '', order.source,
      timestamp(order.createdAt), timestamp(order.succeededAt), order.verification ?? '', order.reviewReason ?? '',
      order.gatewayReference ?? '', order.siteName ?? ''
    ])
  };
}

export function orderTable(records, now) {
  return orderDetails(matchingOrders(records, {}, now).filtered);
}

function csvCell(value) {
  let text = String(value);
  // Preserve normalized phone numbers, but neutralize user-supplied spreadsheet formulas.
  if (/^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(text) && !/^\+[1-9]\d{7,14}$/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function spreadsheet({ headers, widths, rows }, sheet) {
  const header = headers.map(value => ({
    value, fontWeight: 'bold', textColor: '#ffffff', backgroundColor: '#39389d', height: 22
  }));
  const data = rows.map(row => row.map((value, i) => {
    if (headers[i].endsWith('(INR)')) return { value: Number(value), type: Number, format: '#,##0.00' };
    return { value, type: typeof value === 'number' ? Number : String };
  }));
  return writeExcelFile([header, ...data], {
    sheet, stickyRowsCount: 1, columns: widths.map(width => ({ width }))
  }).toBuffer();
}

export async function exportFile(orders, options, now) {
  const { report, format, start, end, name } = options;
  const inRange = Object.values(orders ?? {}).filter(order => order.createdAt >= start && order.createdAt < end);
  const { filtered } = matchingOrders(inRange, options, now);
  const table = report === 'customers' ? customers(filtered) : orderDetails(filtered);
  const count = table.rows.length;
  if (!count) throw problem(404, 'No matching ' + report + '. Try a different date range or filter.');
  let data, type;
  if (format === 'csv') {
    const lines = [table.headers, ...table.rows].map(row => row.map(csvCell).join(','));
    data = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n');
    type = 'text/csv; charset=utf-8';
  } else if (format === 'txt') {
    const records = table.rows.map(row => table.headers.map((header, index) =>
      header + ': ' + String(row[index]).replace(/[\r\n\t\p{Cf}]/gu, ' ')).join('\n'));
    data = Buffer.from(records.join('\n\n') + '\n');
    type = 'text/plain; charset=utf-8';
  } else {
    data = await spreadsheet(table, report === 'customers' ? 'Customers' : 'Orders');
    type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (data.length > 4_500_000) throw problem(413, 'File too large. Choose a shorter date range.');
  return { name, type, count, data };
}
