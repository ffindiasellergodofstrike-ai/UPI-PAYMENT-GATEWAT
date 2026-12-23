const $ = id => document.getElementById(id);
const [id, token] = location.hash.slice(1).split('.');
const money = value => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(value));
let busy = false;
let done = false;
let current;

function updateTimer() {
  if (!current || current.status !== 'pending') return;
  const seconds = Math.max(0, Math.ceil((current.expiresAt - Date.now()) / 1000));
  const remaining = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  $('qr-timer').textContent = 'QR expires in ' + remaining;
  if (seconds === 0) {
    $('payment').hidden = true;
    $('intent').removeAttribute('href');
    showStatus('QR expired. Use Check payment status if you already paid.');
  }
}

function showStatus(message) {
  if ($('status').textContent !== message) $('status').textContent = message;
}

function showReturn(order) {
  const link = $('return-to-store');
  link.hidden = true;
  link.removeAttribute('href');
  if (!order.returnUrl || !['succeeded', 'expired', 'failed'].includes(order.status)) return;
  const url = new URL(order.returnUrl);
  if (url.protocol !== 'https:') return;
  url.searchParams.set('gateway_order_id', order.gatewayReference ?? order.id);
  link.href = url.href;
  link.hidden = false;
}

async function check() {
  if (busy || done) return;
  busy = true;
  $('check').disabled = true;
  try {
    const response = await fetch('/api/gateway?action=checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, token }),
      cache: 'no-store', signal: AbortSignal.timeout(8000)
    });
    const order = await response.json();
    if (!response.ok) throw Error(order.error || 'Request failed');
    current = order;
    $('checkout-brand').textContent = order.siteName ?? '';
    $('checkout-brand').hidden = !order.siteName;
    showReturn(order);
    $('amount').textContent = money(order.payableAmount);
    $('merchant').textContent = order.merchantName ?? '—';
    $('gateway-reference').textContent = order.gatewayReference ?? '';
    $('gateway-reference-row').hidden = !order.gatewayReference;
    $('reference').textContent = order.reference;
    $('requested').textContent = money(order.requestedAmount);
    $('requested-row').hidden = order.requestedAmount === order.payableAmount;
    $('order-details').hidden = false;
    $('check').hidden = false;
    $('payment').hidden = true;
    $('intent').removeAttribute('href');

    if (order.status === 'succeeded') {
      $('amount-label').textContent = 'Amount paid';
      $('payment-heading').textContent = 'Payment successful';
      showStatus('Your payment is verified.');
      $('status').className = 'success';
      $('payment-advice').textContent = order.gatewayReference ? 'Keep the order ID for your records.' : 'Keep the order reference for your records.';
      document.title = 'Payment successful · UPI Gateway';
      $('check').hidden = true;
      done = true;
    } else if (order.status === 'expired') {
      showStatus('QR expired. Already paid? We’ll keep checking while this page is open.');
    } else if (order.status === 'failed') {
      showStatus('This payment link is closed. Ask the merchant for a new link if you still need to pay.');
    } else if (order.status === 'pending' && !order.upiUri) {
      showStatus('Waiting for payment confirmation.');
    } else if (order.upiUri && /^upi:\/\/pay\?/.test(order.upiUri) &&
        /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(order.qr)) {
      $('qr').src = order.qr;
      $('intent').href = order.upiUri;
      $('payment').hidden = false;
      showStatus('Scan the QR in your UPI app and pay the exact amount shown.');
      updateTimer();
    } else {
      showStatus('Payment is currently unavailable.');
    }
  } catch (error) {
    current = null;
    showStatus(error.name === 'TimeoutError' ? 'Status check timed out. We’ll try again.' : error.message);
    $('payment').hidden = true;
    $('intent').removeAttribute('href');
    $('check').hidden = false;
  } finally {
    busy = false;
    $('check').disabled = false;
  }
}

$('check').addEventListener('click', check);
if (/^[a-f0-9-]{36}$/.test(id || '') && /^[a-f0-9]{64}$/.test(token || '')) {
  let lastCheck = 0;
  function poll() {
    if (done || busy || document.hidden) return;
    lastCheck = Date.now();
    void check();
  }
  poll();
  document.addEventListener('visibilitychange', poll);
  const ticker = setInterval(() => done ? clearInterval(ticker) : updateTimer(), 1000);
  const interval = setInterval(() => {
    if (done) clearInterval(interval);
    else if (Date.now() - lastCheck >= (current?.status === 'expired' ? 10_000 : 4000)) poll();
  }, 1000);
} else {
  $('amount').textContent = 'Invalid payment link';
  $('amount-label').hidden = true;
  showStatus('Ask the merchant for a valid payment link.');
}
