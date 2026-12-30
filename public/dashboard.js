import { exportDates } from './export-dates.js';

const $ = id => document.getElementById(id);
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const time = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata'
});
const statusLabels = {
  pending: 'Awaiting payment', succeeded: 'Successful', expired: 'Expired', failed: 'Failed'
};
const state = { page: 1, pages: 1, enabled: false, signedIn: false, refresh: 0 };
let toastTimer;
let selected;
let siteSnapshot = '';

async function request(action, { data, query, key, signal } = {}) {
  const headers = {};
  if (data) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  const response = await fetch('/api/gateway?' + new URLSearchParams({ action, ...query }), {
    method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined,
    credentials: 'same-origin', cache: 'no-store', headers, signal
  });
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error || 'Request failed'), { status: response.status });
  return body;
}

function showMessage(id, message = '') {
  const output = $(id);
  output.textContent = message;
  output.hidden = !message;
}

function loginVisible(show) {
  state.signedIn = !show;
  if (show) {
    $('alert-rows').replaceChildren();
    $('gmail-rows').replaceChildren();
    $('order-rows').replaceChildren();
    $('export-modal').close();
    $('export-form').reset();
    $('filters').reset();
    $('modal').close();
    $('order-details-modal').close();
    $('site-key-modal').close();
    $('hook-modal').close();
    showMessage('site-result');
    $('site-key-value').value = '';
    $('site-list').replaceChildren();
    siteSnapshot = '';
  }
  $('login').hidden = !show;
  $('workspace').hidden = show;
}

function setGateway(enabled) {
  state.enabled = enabled;
  $('gateway-state').textContent = enabled ? 'Payments enabled' : 'Payments paused';
  $('gateway-state').className = 'pill ' + (enabled ? 'status-succeeded' : 'status-pending');
  $('new-link').disabled = !enabled;
  showMessage('notice', enabled ? '' : 'Payment creation is paused. Existing orders remain available for review.');
}

function renderOrders(result) {
  const { counts, orders, page, pages, collectedAmount } = result;
  state.page = page;
  state.pages = pages;
  renderSites(result.sites ?? []);
  setGateway(result.paymentsEnabled);
  $('today').textContent = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) + ' IST';
  $('order-count').textContent = counts[$('filters').elements.status.value];
  $('order-count').hidden = Boolean($('filters').elements.search.value.trim());
  $('collected').textContent = currency.format(collectedAmount);
  $('pending-count').textContent = counts.pending;
  $('success-count').textContent = counts.succeeded;
  $('observer-id').textContent = result.deviceId || 'Set ANDROID_DEVICE_ID in Vercel';
  $('page-summary').textContent = 'Page ' + page + ' of ' + pages;
  $('prev').disabled = page <= 1;
  $('next').disabled = page >= pages;
  $('empty').hidden = orders.length > 0;
  $('order-rows').replaceChildren(...orders.map(orderRow));
}

const logTime = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  second: '2-digit', timeZone: 'Asia/Kolkata', hour12: true
});
let logRequest = 0;
async function refreshAlerts() {
  const seq = ++logRequest;
  try {
    const { alerts } = await request('dashboard-alerts');
    if (!state.signedIn || seq !== logRequest) return;
    const headers = $('alert-rows').closest('table').tHead.rows[0].cells;
    $('alert-rows').replaceChildren(...alerts.map(alert => {
      const row = document.createElement('tr');
      row.insertCell().textContent = alert.amount ? currency.format(alert.amount) : '—';
      row.insertCell().textContent = alert.paymentAt
        ? (alert.precisionMs === 60000 ? time : logTime).format(alert.paymentAt) : '—';
      for (const at of [alert.postedAt, alert.at]) row.insertCell().textContent = at ? logTime.format(at) : '—';
      row.insertCell().textContent = alert.result.replaceAll('_', ' ');
      row.insertCell().textContent = alert.reason?.replaceAll('_', ' ') || '—';
      row.insertCell().textContent = alert.orderId || '—';
      Array.from(row.cells).forEach((cell, index) => {
        cell.dataset.label = headers[index].textContent;
      });
      return row;
    }));
    showMessage('alert-summary', alerts.length ? '' : 'No recent observer notifications.');
  } catch (error) {
    if (seq === logRequest) showMessage('alert-summary', error.message);
  }
}
$('refresh-alerts').addEventListener('click', refreshAlerts);

let gmailRequest = 0;
async function refreshGmail() {
  const seq = ++gmailRequest;
  try {
    const result = await request('dashboard-gmail');
    if (!state.signedIn || seq !== gmailRequest) return;
    $('gmail-connection').textContent = result.configured ? 'Configured' : 'Setup required';
    $('gmail-push').textContent = result.pushConfigured ? 'Configured' : 'Scheduled scan';
    $('gmail-auto').textContent = result.autoConfirm ? 'Enabled' : 'Off';
    const body = $('gmail-rows');
    const headers = body.closest('table').tHead.rows[0].cells;
    body.replaceChildren(...result.alerts.map(alert => {
      const row = document.createElement('tr');
      const values = [alert.amount ? currency.format(alert.amount) : '—', logTime.format(alert.at),
        alert.result.replaceAll('_', ' '), alert.reason?.replaceAll('_', ' ') || '—', alert.gatewayReference || alert.orderId || '—'];
      values.forEach((value, index) => {
        const cell = row.insertCell();
        cell.textContent = value;
        cell.dataset.label = headers[index].textContent;
      });
      return row;
    }));
    showMessage('gmail-summary', result.alerts.length ? '' : 'No recent email alerts.');
  } catch (error) {
    if (seq === gmailRequest) showMessage('gmail-summary', error.message);
  }
}
$('refresh-gmail').addEventListener('click', refreshGmail);

function orderRow(order) {
  const row = document.createElement('tr');
  const reference = row.insertCell();
  reference.textContent = order.gatewayReference ?? order.reference;
  if (order.gatewayReference) {
    reference.className = 'order-with-reference';
    const storefront = document.createElement('small');
    storefront.textContent = order.reference;
    reference.append(storefront);
  }
  reference.title = order.id + (order.utr ? ' · UTR ' + order.utr : '');
  const customer = row.insertCell();
  customer.className = 'customer-cell';
  if (order.customer) {
    const name = document.createElement('strong');
    name.textContent = order.customer.name;
    const contact = document.createElement('small');
    contact.append(order.customer.mobile, document.createElement('br'), order.customer.email);
    customer.append(name, contact);
  } else {
    customer.textContent = '—';
  }
  row.insertCell().textContent = currency.format(order.payableAmount);
  const badge = document.createElement('span');
  badge.className = 'pill status-' + order.status;
  badge.textContent = order.reviewReason ? 'Review needed' : statusLabels[order.status];
  if (order.reviewReason === 'reused_amount') badge.title = 'A credit matched a previously issued amount without a checkout reference';
  if (order.reviewReason === 'reservation_boundary' || order.reviewReason === 'expiry_boundary') {
    badge.title = 'The reported payment time overlaps a boundary of the reservation';
  }
  row.insertCell().append(badge);
  row.insertCell().textContent = order.siteName || ({ dashboard: 'Dashboard', 'garena-shop': 'Garena Shop' }[order.source] ?? 'API');
  row.insertCell().textContent = time.format(order.createdAt);
  const actions = row.insertCell();
  actions.append(button('Details', () => showOrderDetails(order)));
  if (state.enabled && order.status === 'pending' && order.canClose) {
    actions.append(button('Link', async () => {
      try { showLink(await request('dashboard-link', { data: { id: order.id } })); }
      catch (error) { toast(error.message); }
    }));
  }
  if (state.enabled && order.legacyAndroidMatch) {
    actions.append(button('Recheck Android', async () => {
      try {
        await request('dashboard-recheck', { data: { id: order.id } });
        toast('Android payment confirmed');
        void refresh();
      } catch (error) { toast(error.message); }
    }));
  }
  if (state.enabled && order.status !== 'succeeded') {
    actions.append(button('Verify', () => {
      selected = order;
      $('verify-form').reset();
      $('verify-form').elements.reference.value = order.utr || '';
      $('verify-context').textContent = order.reference + ' · ' + currency.format(order.payableAmount) + ' payable';
      openModal('Verify payment', 'verify-form');
    }));
  }
  if (state.enabled && order.canClose) {
    actions.append(button('Mark failed', () => {
      selected = order;
      $('fail-context').textContent = 'Mark ' + order.reference + ' as failed?';
      openModal('Mark order failed', 'fail-form');
    }));
  }
  return row;
}

function button(label, click) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'secondary';
  el.textContent = label;
  if (label === 'Mark failed') el.dataset.action = 'fail';
  el.addEventListener('click', click);
  return el;
}

function showOrderDetails(order) {
  const fields = [
    ['Gateway Order ID', order.gatewayReference], ['Internal order ID', order.id], ['Store reference', order.reference],
    ['Website', order.siteName], ['Status', statusLabels[order.status]],
    ['Requested amount', currency.format(order.requestedAmount)], ['Payable amount', currency.format(order.payableAmount)],
    ['Payment method', 'UPI'], ['Verification source', order.verification?.replaceAll('_', ' ')],
    ['UTR', order.utr], ['Created (IST)', time.format(order.createdAt)],
    ['Paid (IST)', order.succeededAt ? time.format(order.succeededAt) : null],
    ['Customer name', order.customer?.name], ['Mobile', order.customer?.mobile], ['Email', order.customer?.email],
    ['Review reason', order.reviewReason?.replaceAll('_', ' ')]
  ];
  $('order-details-list').replaceChildren(...fields.filter(([, value]) => value).flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    return [term, description];
  }));
  $('order-details-modal').showModal();
}

function renderSites(sites) {
  const snapshot = JSON.stringify(sites);
  if (snapshot === siteSnapshot) return;
  siteSnapshot = snapshot;
  for (const select of [$('filters').elements.website, $('link-website')]) {
    const value = select.value;
    const options = select.id === 'link-website'
      ? [new Option('Direct payment link', ''), ...sites.filter(site => site.active).map(site => new Option(site.name, site.id))]
      : [new Option('All websites', 'all'), new Option('Direct and legacy', 'legacy'), ...sites.map(site => new Option(site.name, site.id))];
    select.replaceChildren(...options);
    if (options.some(option => option.value === value)) select.value = value;
  }
  $('sites-empty').hidden = sites.length > 0;
  $('site-list').replaceChildren(...sites.map(site => {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    const origin = document.createElement('small');
    const controls = document.createElement('div');
    title.textContent = site.name;
    origin.textContent = site.origin + (site.active ? '' : ' · Disabled');
    controls.className = 'heading-actions';
    if (site.webhookEnabled) origin.textContent += site.active ? ' · Webhook enabled' : ' · Webhook paused';
    controls.append(button('Webhook', () => openHookSettings(site)), button('Rotate key', () => {
      if (window.confirm('Rotate the key for ' + site.name + '? Its current key will stop working.')) void updateSite(site.id, 'rotate');
    }), button(site.active ? 'Disable' : 'Enable', () => void updateSite(site.id, site.active ? 'disable' : 'enable')));
    row.append(title, origin, controls);
    return row;
  }));
}

function openHookSettings(site) {
  const form = $('hook-form');
  form.reset();
  form.elements.id.value = site.id;
  $('hook-url').value = site.webhookUrl;
  $('hook-secret').required = !site.webhookConfigured;
  $('hook-note').textContent = site.webhookConfigured
    ? 'Leave blank to keep the saved secret. A new value replaces it for future deliveries and retries.'
    : 'Paste the existing website secret (32–256 characters) or generate one.';
  $('disable-hook').hidden = !site.webhookEnabled;
  showMessage('hook-error');
  showMessage('hook-status', hookStatus(site));
  $('hook-modal').showModal();
}

$('close-hook').onclick = () => $('hook-modal').close();
$('hook-modal').addEventListener('close', () => $('hook-form').reset());
$('copy-hook-url').onclick = () => copy($('hook-url').value);
$('generate-hook').onclick = () => {
  showMessage('hook-error');
  showMessage('hook-status', 'New secret generated. Copy it before saving.');
  $('hook-secret').value = Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, '0')).join('');
};
$('copy-hook-secret').onclick = () => {
  if ($('hook-secret').value) {
    navigator.clipboard.writeText($('hook-secret').value).then(() => showMessage('hook-status', 'Secret copied. Save it on the website server.'))
      .catch(() => showMessage('hook-error', 'Copy failed. Check clipboard permission.'));
  }
  else showMessage('hook-error', 'Enter or generate a secret to copy.');
};

function hookStatus(site) {
  if (site.webhookEnabled) return site.active ? 'Webhook enabled' : 'Webhook saved, website disabled';
  return site.webhookConfigured ? 'Webhook disabled' : 'No signing secret saved';
}

let hookBusy = false;
$('hook-modal').addEventListener('cancel', event => { if (hookBusy) event.preventDefault(); });

async function hookAction(operation) {
  if (hookBusy) return;
  const form = $('hook-form');
  const id = form.elements.id.value;
  const read = operation === 'read';
  const revision = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const data = { id, operation, revision };
  if (operation === 'webhook') data.signingSecret = $('hook-secret').value;
  const check = () => request('dashboard-site-read', { query: { id }, signal: AbortSignal.timeout(10000) });
  hookBusy = true;
  const controls = $('hook-modal').querySelectorAll('button, input');
  controls.forEach(el => { el.disabled = true; });
  $('save-hook').textContent = read ? 'Save & enable' : 'Saving…';
  showMessage('hook-error');
  showMessage('hook-status', read ? 'Reading saved settings…' : 'Saving and checking your settings…');
  try {
    let result;
    try {
      result = read ? await check() : await request('dashboard-site-update', { data, signal: AbortSignal.timeout(18000) });
    } catch (error) {
      if (read || (error.status && error.status < 500)) throw error;
      showMessage('hook-status', 'Response interrupted. Checking the saved version…');
      result = await check();
    }
    const site = result.site;
    if (site?.id !== id || (!read && (site.webhookRevision !== revision ||
        site.webhookEnabled !== (operation === 'webhook')))) {
      throw new Error('Could not confirm this save. Keep your secret and check saved status before retrying.');
    }
    if (!state.signedIn || !$('hook-modal').open) return;
    ++state.refresh;
    renderSites(JSON.parse(siteSnapshot).map(item => item.id === id ? site : item));
    const message = site.name + ' · ' + hookStatus(site);
    if (read) {
      $('disable-hook').hidden = !site.webhookEnabled;
      $('hook-secret').required = !site.webhookConfigured;
      showMessage('hook-status', 'Saved settings · ' + message + '. Unsaved input is unchanged.');
      return;
    }
    $('hook-modal').close();
    showMessage('site-result', 'Saved and verified · ' + message);
    toast(message);
  } catch (error) {
    showMessage('hook-status');
    showMessage('hook-error', error.status === 401 ? 'Session expired. Sign in again before saving.'
      : ['TimeoutError', 'AbortError', 'TypeError', 'SyntaxError'].includes(error.name)
        ? 'No confirmation received. Keep your secret and check saved status when connected.' : error.message);
    $('hook-error').scrollIntoView({ block: 'nearest' });
  } finally {
    controls.forEach(el => { el.disabled = false; });
    $('save-hook').textContent = 'Save & enable';
    hookBusy = false;
  }
}
$('hook-form').onsubmit = event => { event.preventDefault(); void hookAction('webhook'); };
$('disable-hook').onclick = () => void hookAction('webhook-off');
$('read-hook').onclick = () => void hookAction('read');

function showSiteKey({ site, apiKey }) {
  if (!state.signedIn || !apiKey) return;
  $('site-key-value').value = apiKey;
  $('site-key-note').textContent = 'Save the key for ' + site.name + ' in your storefront backend. It is displayed once.';
  $('site-key-modal').showModal();
}

async function updateSite(id, operation) {
  try {
    const result = await request('dashboard-site-update', { data: { id, operation } });
    showMessage('site-list-error');
    showSiteKey(result);
    await refresh();
  } catch (error) {
    showMessage('site-list-error', error.message);
  }
}

async function refresh(page = state.page) {
  const seq = ++state.refresh;
  const filters = Object.fromEntries(new FormData($('filters')));
  try {
    const result = await request('dashboard-orders', { query: { ...filters, page } });
    if (seq !== state.refresh) return;
    loginVisible(false);
    renderOrders(result);
    if (!$('android-page').hidden) void refreshAlerts();
  } catch (error) {
    if (seq !== state.refresh) return;
    if (!state.signedIn || error.status === 401) {
      loginVisible(true);
      if (error.status !== 401) showMessage('login-error', error.message);
    } else {
      showMessage('notice', error.message);
    }
  }
}

function openModal(title, section) {
  $('modal-title').textContent = title;
  for (const id of ['create-form', 'link-result', 'verify-form', 'fail-form']) $(id).hidden = id !== section;
  showMessage('modal-error');
  if (!$('modal').open) $('modal').showModal();
}

function showLink(order) {
  if (!order.qr || !order.checkoutUrl || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(order.qr)) {
    throw new Error('This payment link is no longer available.');
  }
  const checkout = new URL(order.checkoutUrl);
  if (checkout.protocol !== 'https:') throw new Error('Invalid checkout address');
  $('qr').src = order.qr;
  $('link-amount').textContent = currency.format(order.payableAmount);
  $('link-expiry').textContent = 'QR expires ' + time.format(order.expiresAt) + ' IST';
  $('link-order-id').textContent = order.gatewayReference ? 'Order ID ' + order.gatewayReference : '';
  $('link-order-id').hidden = !order.gatewayReference;
  $('checkout-url').value = checkout.href;
  $('open-checkout').href = checkout.href;
  openModal('Payment link ready', 'link-result');
}

function toast(message) {
  showMessage('toast', message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => showMessage('toast'), 2600);
}
async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast('Copied to clipboard');
  } catch {
    toast('Clipboard is unavailable. Select and copy the text.');
  }
}

function onSubmit(id, errorId, fn) {
  $(id).addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    showMessage(errorId);
    try { await fn(Object.fromEntries(new FormData(form))); }
    catch (error) { showMessage(errorId, error.message); }
    finally { submit.disabled = false; }
  });
}

const exportForm = $('export-form');
const fields = exportForm.elements;
const exportModal = $('export-modal');
let download;
fields.status.replaceChildren(...Array.from($('filters').elements.status.options, option => option.cloneNode(true)));

function updatePeriod() {
  const period = fields.period.value;
  const all = period === 'all';
  $('export-dates').hidden = all;
  fields.from.disabled = fields.to.disabled = all;
  const { from, to } = exportDates(period);
  fields.from.max = fields.to.max = to;
  if (period !== 'custom') {
    fields.from.value = from;
    fields.to.value = to;
  }
}

function describeExport() {
  $('report-hint').textContent = fields.report.value === 'orders'
    ? 'One row per order, including name, mobile and email when provided.'
    : 'One row per mobile number, with the latest matching name and email. Orders without contacts are skipped.';
  const labels = { xlsx: 'Download Excel', csv: 'Download CSV', txt: 'Download text report' };
  $('download-label').textContent = download ? 'Preparing file…' : labels[fields.format.value];
}

$('export').addEventListener('click', () => {
  exportForm.reset();
  fields.search.value = $('filters').elements.search.value.trim();
  $('export-search').hidden = !fields.search.value;
  fields.status.value = $('filters').elements.status.value;
  fields.website.replaceChildren(...Array.from($('filters').elements.website.options, option => option.cloneNode(true)));
  fields.website.value = $('filters').elements.website.value;
  showMessage('export-error');
  updatePeriod();
  describeExport();
  exportModal.showModal();
});
fields.period.addEventListener('change', updatePeriod);
$('export-dates').addEventListener('input', () => { fields.period.value = 'custom'; });
exportForm.addEventListener('change', () => {
  showMessage('export-error');
  describeExport();
});
$('close-export').addEventListener('click', () => exportModal.close());
exportModal.addEventListener('close', () => download?.abort());

onSubmit('export-form', 'export-error', async ({ period, ...options }) => {
  download = new AbortController();
  describeExport();
  try {
    const response = await fetch('/api/dashboard-export', {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      cache: 'no-store', body: JSON.stringify(options), signal: download.signal
    });
    if (response.status === 401) {
      state.refresh++;
      loginVisible(true);
      showMessage('login-error', 'Session expired. Sign in to export again.');
      return;
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || 'Could not export data. Please try again.');
    }
    const filename = response.headers.get('content-disposition')?.match(/filename="([\w.-]+)"/)?.[1];
    if (!filename) throw new Error('No download received. Please try again.');
    const file = await response.blob();
    if (!exportModal.open || !state.signedIn || download.signal.aborted) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    exportModal.close();
    const count = response.headers.get('x-export-count');
    toast('Exported ' + count + ' ' + (count === '1' ? options.report.slice(0, -1) : options.report));
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally {
    download = null;
    describeExport();
  }
});

onSubmit('login-form', 'login-error', async data => {
  await request('dashboard-login', { data });
  $('login-form').reset();
  await refresh(1);
});
$('logout').addEventListener('click', async () => {
  try {
    await request('dashboard-logout', { data: {} });
    state.refresh++;
    loginVisible(true);
  } catch (error) { toast(error.message); }
});

$('new-link').addEventListener('click', () => {
  $('create-form').reset();
  $('link-return-row').hidden = true;
  $('create-form').dataset.key = crypto.randomUUID();
  openModal('Create payment link', 'create-form');
});
onSubmit('create-form', 'modal-error', async fields => {
  const { reference, amount, siteId, returnUrl, customerName: name, customerMobile: mobile, customerEmail: email } = fields;
  const data = { reference, amount };
  if (siteId) Object.assign(data, { siteId, ...(returnUrl && { returnUrl }) });
  if ([name, mobile, email].some(value => value.trim())) data.customer = { name, mobile, email };
  const created = await request('dashboard-create', { data, key: $('create-form').dataset.key });
  showLink(created);
  void refresh(1);
});
$('link-website').addEventListener('change', () => {
  $('link-return-row').hidden = !$('link-website').value;
  $('create-form').elements.returnUrl.value = '';
});
onSubmit('site-form', 'site-error', async data => {
  showSiteKey(await request('dashboard-site-create', { data }));
  $('site-form').reset();
  await refresh();
});
$('close-details').addEventListener('click', () => $('order-details-modal').close());
$('close-site-key').addEventListener('click', () => $('site-key-modal').close());
$('site-key-modal').addEventListener('close', () => { $('site-key-value').value = ''; });
$('copy-site-key').addEventListener('click', () => copy($('site-key-value').value));
onSubmit('verify-form', 'modal-error', async data => {
  await request('dashboard-confirm', { data: { ...data, id: selected.id } });
  $('modal').close();
  toast('Payment verified');
  void refresh();
});
onSubmit('fail-form', 'modal-error', async () => {
  await request('dashboard-fail', { data: { id: selected.id } });
  $('modal').close();
  toast('Order marked failed');
  void refresh();
});
$('close-modal').addEventListener('click', () => $('modal').close());
$('copy-link').addEventListener('click', () => copy($('checkout-url').value));
$('refresh').addEventListener('click', () => refresh());
$('prev').addEventListener('click', () => refresh(state.page - 1));
$('next').addEventListener('click', () => refresh(state.page + 1));
$('filters').addEventListener('submit', event => { event.preventDefault(); void refresh(1); });
$('filters').elements.status.addEventListener('change', () => refresh(1));
$('filters').elements.website.addEventListener('change', () => refresh(1));
for (const item of document.querySelectorAll('[data-page]')) {
  item.addEventListener('click', () => {
    for (const button of document.querySelectorAll('[data-page]')) {
      if (button === item) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
      $(button.dataset.page + '-page').hidden = button !== item;
    }
    if (item.dataset.page === 'android') void refreshAlerts();
    if (item.dataset.page === 'gmail') void refreshGmail();
  });
}
$('observer-origin').textContent = location.origin;
$('api-example').textContent = [
  "curl -X POST '" + location.origin + "/api/gateway?action=create' \\",
  '  -H "Authorization: Bearer $WEBSITE_API_KEY" \\',
  "  -H 'Idempotency-Key: A-1234' \\",
  "  -H 'Content-Type: application/json' \\",
  '  -d \'{"reference":"A-1234","amount":"550.00","currency":"INR","customer":{"name":"Test Customer","mobile":"+919876543210","email":"customer@example.com"}}\''
].join('\n');
$('copy-example').addEventListener('click', () => copy($('api-example').textContent));
$('verify-api-example').textContent = [
  "curl -X POST '" + location.origin + "/api/gateway?action=verify' \\",
  '  -H "Authorization: Bearer $WEBSITE_API_KEY" \\',
  "  -H 'Content-Type: application/json' \\",
  '  -d \'{"id":"GWP00000000000101","reference":"A-1234","payableAmount":"550.00","currency":"INR"}\''
].join('\n');
$('copy-verify-example').addEventListener('click', () => copy($('verify-api-example').textContent));
void refresh();
setInterval(() => { if (state.signedIn && !document.hidden) void refresh(); }, 12_000);
