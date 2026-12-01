const $ = id => document.getElementById(id);
const [id, token] = location.hash.slice(1).split('.');
const money = value => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(value));
let busy = false;
let done = false;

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
    $('amount').textContent = money(order.payableAmount);
    $('reference').textContent = 'Order ' + order.reference + ' · Requested ' + money(order.requestedAmount);
    $('check').hidden = false;
    $('payment').hidden = true;

    if (order.status === 'succeeded') {
      $('status').textContent = order.verification === 'android_notification'
        ? 'Payment matched from your merchant’s Paytm notification.'
        : 'Payment confirmed by the merchant.';
      $('check').hidden = true;
      done = true;
    } else if (order.status === 'detected') {
      $('status').textContent = 'Payment detected. Awaiting merchant confirmation.';
    } else if (order.status === 'expired') {
      $('status').textContent = 'Checkout expired. If you already paid, contact the merchant.';
    } else if (order.upiUri && /^upi:\/\/pay\?/.test(order.upiUri) &&
        /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(order.qr)) {
      $('qr').src = order.qr;
      $('intent').href = order.upiUri;
      $('payment').hidden = false;
      $('status').textContent = 'Scan and pay the exact amount shown.';
    } else {
      $('status').textContent = 'Payment is currently unavailable.';
    }
  } catch (error) {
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
  const interval = setInterval(() => done ? clearInterval(interval) : check(), 8000);
} else {
  $('amount').textContent = 'Invalid payment link';
  $('status').textContent = 'Ask the merchant for a valid payment link.';
}
