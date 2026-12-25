import { randomBytes } from 'node:crypto';
import { digest, problem } from './payments.mjs';

const siteIdPattern = /^[a-f0-9]{32}$/;
const credential = /^gw_site_([a-f0-9]{32})_[\w-]{43}$/;

export function newSiteKey(id) {
  return 'gw_site_' + id + '_' + randomBytes(32).toString('base64url');
}

export function siteCredential(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(credential);
  if (!match) throw problem(401, 'Unauthorized');
  return { id: match[1], keyHash: digest(value) };
}

function httpsAddress(value) {
  if (typeof value !== 'string' || value.length > 1024) throw problem(400, 'Enter a valid HTTPS URL');
  let url;
  try { url = new URL(value); } catch { throw problem(400, 'Enter a valid HTTPS URL'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw problem(400, 'Enter a valid HTTPS URL');
  return url;
}

export function siteDetails(data) {
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || name.length > 80 || /\p{C}/u.test(name)) throw problem(400, 'Enter a website name up to 80 characters');
  const url = httpsAddress(data.origin);
  if (url.pathname !== '/' || url.search || url.hash) throw problem(400, 'Enter the website origin without a path');
  return { name, origin: url.origin };
}

export function siteUpdate(data) {
  if (typeof data.id !== 'string' || !siteIdPattern.test(data.id) ||
      !['rotate', 'disable', 'enable', 'webhook', 'webhook-off'].includes(data.operation)) throw problem(400, 'Invalid website update');
  const hook = ['webhook', 'webhook-off'].includes(data.operation);
  if (hook && data.revision !== undefined && (typeof data.revision !== 'string' || !/^[a-f0-9]{32}$/.test(data.revision))) {
    throw problem(400, 'Invalid webhook save ID');
  }
  return { id: data.id, operation: data.operation, ...(hook && data.revision && { revision: data.revision }) };
}

export function siteReturnUrl(value, site) {
  if (value === undefined || value === '') return null;
  if (!site) throw problem(400, 'Choose a registered website to set a return URL');
  const url = httpsAddress(value);
  if (url.origin !== site.origin) throw problem(400, 'Return URL must use the registered website origin');
  return url.href;
}

export function siteView({ id, name, origin, active, hook }) {
  return { id, name, origin, active, webhookUrl: origin + '/api/payment-webhook',
    webhookRevision: hook?.revision ?? null, webhookEnabled: Boolean(hook?.enabled), webhookConfigured: Boolean(hook?.sealed) };
}
