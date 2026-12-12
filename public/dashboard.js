const $ = id => document.getElementById(id);
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const time = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata'
});
const statusLabels = {
  pending: 'Pending', detected: 'Detected', succeeded: 'Successful', expired: 'Expired', failed: 'Failed'
};
const state = { page: 1, pages: 1, enabled: false, signedIn: false, refresh: 0 };
let toastTimer;
let selected;

async function request(action, { data, query, key } = {}) {
  const headers = {};
  if (data) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  const response = await fetch('/api/gateway?' + new URLSearchParams({ action, ...query }), {
    method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined,
    credentials: 'same-origin', cache: 'no-store', headers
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
  if (show) $('alert-rows').replaceChildren();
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
  setGateway(result.paymentsEnabled);
  $('collected').textContent = currency.format(collectedAmount);
  $('pending-count').textContent = counts.pending;
  $('detected-count').textContent = counts.detected;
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
    $('alert-rows').replaceChildren(...alerts.map(alert => {
      const row = document.createElement('tr');
      row.insertCell().textContent = alert.amount ? currency.format(alert.amount) : '—';
      row.insertCell().textContent = alert.paymentAt
        ? (alert.precisionMs === 60000 ? time : logTime).format(alert.paymentAt) : '—';
      for (const at of [alert.postedAt, alert.at]) row.insertCell().textContent = at ? logTime.format(at) : '—';
      row.insertCell().textContent = alert.result.replaceAll('_', ' ');
      row.insertCell().textContent = alert.reason?.replaceAll('_', ' ') || '—';
      row.insertCell().textContent = alert.orderId || '—';
      return row;
    }));
    showMessage('alert-summary', alerts.length ? '' : 'No recent observer notifications.');
  } catch (error) {
    if (seq === logRequest) showMessage('alert-summary', error.message);
  }
}
$('refresh-alerts').addEventListener('click', refreshAlerts);

function orderRow(order) {
  const row = document.createElement('tr');
  const reference = row.insertCell();
  reference.textContent = order.reference;
  reference.title = order.id + (order.utr ? ' · UTR ' + order.utr : '');
  const customer = row.insertCell();
  customer.className = 'customer-cell';
  if (order.customer) {
    const name = document.createElement('strong');
    name.textContent = order.customer.name;
    const contact = document.createElement('small');
    contact.textContent = order.customer.mobile + ' · ' + order.customer.email;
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
  row.insertCell().textContent = order.source === 'dashboard' ? 'Dashboard' : 'API';
  row.insertCell().textContent = time.format(order.createdAt);
  const actions = row.insertCell();
  if (state.enabled && order.status === 'pending') {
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
  if (state.enabled && order.verification !== 'dashboard_verified') {
    actions.append(button('Verify', () => {
      selected = order;
      $('verify-form').reset();
      $('verify-form').elements.reference.value = order.utr || '';
      $('verify-context').textContent = order.reference + ' · ' + currency.format(order.payableAmount) + ' payable';
      openModal('Verify payment', 'verify-form');
    }));
  }
  if (state.enabled && ['pending', 'expired'].includes(order.status)) {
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
  el.addEventListener('click', click);
  return el;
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

onSubmit('login-form', 'login-error', async data => {
  await request('dashboard-login', { data });
  $('login-form').reset();
  await refresh(1);
});
$('logout').addEventListener('click', async () => {
  try {
    await request('dashboard-logout', { data: {} });
    state.refresh++;
    $('order-rows').replaceChildren();
    loginVisible(true);
  } catch (error) { toast(error.message); }
});

$('new-link').addEventListener('click', () => {
  $('create-form').reset();
  $('create-form').dataset.key = crypto.randomUUID();
  openModal('Create payment link', 'create-form');
});
onSubmit('create-form', 'modal-error', async fields => {
  const { reference, amount, customerName: name, customerMobile: mobile, customerEmail: email } = fields;
  const data = { reference, amount };
  if ([name, mobile, email].some(value => value.trim())) data.customer = { name, mobile, email };
  const created = await request('dashboard-create', { data, key: $('create-form').dataset.key });
  showLink(created);
  void refresh(1);
});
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
for (const item of document.querySelectorAll('[data-page]')) {
  item.addEventListener('click', () => {
    for (const button of document.querySelectorAll('[data-page]')) {
      if (button === item) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
      $(button.dataset.page + '-page').hidden = button !== item;
    }
    if (item.dataset.page === 'android') void refreshAlerts();
  });
}
$('observer-origin').textContent = location.origin;
$('api-example').textContent = [
  "curl -X POST '" + location.origin + "/api/gateway?action=create' \\",
  '  -H "Authorization: Bearer $GATEWAY_API_KEY" \\',
  "  -H 'Idempotency-Key: A-1234' \\",
  "  -H 'Content-Type: application/json' \\",
  '  -d \'{"reference":"A-1234","amount":"550.00","currency":"INR","customer":{"name":"Test Customer","mobile":"+919876543210","email":"customer@example.com"}}\''
].join('\n');
$('copy-example').addEventListener('click', () => copy($('api-example').textContent));
void refresh();
setInterval(() => { if (state.signedIn && !document.hidden) void refresh(); }, 12_000);
