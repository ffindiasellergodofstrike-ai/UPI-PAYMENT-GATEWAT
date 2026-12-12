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
    $('status').textContent = 'QR expired. If you already paid, check your payment status below.';
  }
}

async function check() {
  if (busy || done) return;
  busy = true;
  try {
    const response = await fetch('/api/gateway?action=checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, token }),
      cache: 'no-store'
    });
    const order = await response.json();
    if (!response.ok) throw Error(order.error || 'Request failed');
    current = order;
    $('amount').textContent = money(order.payableAmount);
    $('reference').textContent = 'Order ' + order.reference + ' · Requested ' + money(order.requestedAmount);
    $('check').hidden = false;
    $('payment').hidden = true;

    if (order.status === 'succeeded') {
      $('status').textContent = 'Payment Successful';
      $('status').className = 'success';
      $('reference').textContent = 'Order ' + order.reference;
      $('payment-advice').textContent = 'Your payment is complete. Please do not pay again.';
      $('intent').removeAttribute('href');
      document.title = 'Payment Successful · UPI Gateway';
      $('check').hidden = true;
      done = true;
    } else if (order.status === 'detected') {
      $('status').textContent = 'Payment detected. Awaiting merchant confirmation.';
    } else if (order.status === 'expired') {
      $('status').textContent = Date.now() < order.matchUntil
        ? 'QR expired. If you already paid, check your payment status below.'
        : 'Checkout expired. If you already paid, contact the merchant with your receipt.';
    } else if (order.upiUri && /^upi:\/\/pay\?/.test(order.upiUri) &&
        /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(order.qr)) {
      $('qr').src = order.qr;
      $('intent').href = order.upiUri;
      $('payment').hidden = false;
      $('status').textContent = 'Scan and pay the exact amount shown.';
      updateTimer();
    } else {
      $('status').textContent = 'Payment is currently unavailable.';
    }
  } catch (error) {
    current = null;
    $('status').textContent = error.message;
    $('payment').hidden = true;
    $('check').hidden = false;
  } finally {
    busy = false;
  }
}

$('check').addEventListener('click', check);
if (/^[a-f0-9-]{36}$/.test(id || '') && /^[a-f0-9]{64}$/.test(token || '')) {
  check();
  const ticker = setInterval(() => done ? clearInterval(ticker) : updateTimer(), 1000);
  const interval = setInterval(() => done ? clearInterval(interval) : check(), 8000);
} else {
  $('amount').textContent = 'Invalid payment link';
  $('status').textContent = 'Ask the merchant for a valid payment link.';
}
