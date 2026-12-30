import { createHmac, timingSafeEqual } from 'node:crypto';
import { digest, problem } from './payments.mjs';

export function secret(key, required = true) {
  const value = process.env[key];
  if (typeof value === 'string' && value.length >= 32 && !/^(?:YOUR_|CHANGE_ME)/i.test(value)) return value;
  if (required) throw problem(503, key + ' is not configured');
  return null;
}

export function fixedEqual(actual, expected) {
  return typeof actual === 'string' && typeof expected === 'string' &&
    timingSafeEqual(Buffer.from(digest(actual), 'hex'), Buffer.from(digest(expected), 'hex'));
}

export function mac(key, value) {
  return createHmac('sha256', key).update(value).digest('hex');
}

export function requireBearer(req, key) {
  if (!fixedEqual(req.headers.authorization, 'Bearer ' + secret(key))) throw problem(401, 'Unauthorized');
}

export function verificationModes() {
  return {
    autoConfirm: process.env.ANDROID_AUTO_CONFIRM === 'true',
    gmailAutoConfirm: process.env.GMAIL_AUTO_CONFIRM === 'true'
  };
}

// Only carry merchant metadata from a matching Paytm QR. A shop QR signature
// and its secure mode do not authenticate a newly constructed order URI.
export function paytmQrFields(vpa, value) {
  if (!value?.trim()) return {};
  const fields = new URLSearchParams(value.trim());
  const mc = fields.get('mc');
  const orgid = fields.get('orgid');
  const paytmqr = fields.get('paytmqr');
  if (fields.size !== 3 || !/^\d{4}$/.test(mc) || mc === '0000' ||
      !/^\d{6}$/.test(orgid) || !/^[a-z0-9]+$/i.test(paytmqr ?? '') ||
      vpa?.toLowerCase() !== 'paytmqr' + paytmqr.toLowerCase() + '@paytm') {
    throw problem(503, 'Invalid PAYTM_QR_FIELDS for receiving account');
  }
  return { mc, orgid, paytmqr };
}

export function settings() {
  const vpa = process.env.PAYTM_UPI_ID?.trim();
  const name = process.env.PAYTM_PAYEE_NAME?.trim();
  const baseUrl = process.env.APP_BASE_URL;
  if (!vpa || !/^[a-z0-9._-]+@[a-z0-9-]+$/i.test(vpa) || !name || name.length > 80 || !baseUrl) {
    throw problem(503, 'Receiving account or checkout URL is not configured');
  }
  const origin = httpsUrl(baseUrl);
  if (origin.pathname !== '/' || origin.search) throw problem(503, 'APP_BASE_URL must be an origin');
  const webhookUrl = process.env.MERCHANT_WEBHOOK_URL ? httpsUrl(process.env.MERCHANT_WEBHOOK_URL).href : null;
  if (webhookUrl) secret('MERCHANT_WEBHOOK_SECRET');
  const shopWebhookUrl = process.env.SHOP_PAYMENT_WEBHOOK_URL;
  let shopWebhook = null;
  if (shopWebhookUrl) {
    const url = httpsUrl(shopWebhookUrl);
    const origins = new Set([url.origin, ...(process.env.SHOP_PAYMENT_WEBHOOK_SITE_ORIGINS ?? '')
      .split(',').map(origin => origin.trim()).filter(Boolean).map(origin => {
        const address = httpsUrl(origin);
        if (address.pathname !== '/' || address.search) throw problem(503, 'Invalid shop webhook site origin');
        return address.origin;
      })]);
    secret('SHOP_PAYMENT_WEBHOOK_SECRET');
    shopWebhook = { url: url.href, origins };
  }
  return {
    vpa, name, origin: origin.origin, webhookUrl, shopWebhook, account: digest(vpa.toLowerCase()),
    qrFields: paytmQrFields(vpa, process.env.PAYTM_QR_FIELDS),
    ...verificationModes()
  };
}

function httpsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw problem(503, 'Invalid HTTPS configuration'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw problem(503, 'Invalid HTTPS configuration');
  return url;
}
