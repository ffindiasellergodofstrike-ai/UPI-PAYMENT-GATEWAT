import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { secret } from './config.mjs';
import { problem } from './payments.mjs';

export function hookUrl(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.port ||
      !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.startsWith('[')) {
    throw problem(400, 'Use a public HTTPS website domain on port 443');
  }
  return url.origin + '/api/payment-webhook';
}

function key(id) {
  return hkdfSync('sha256', secret('GATEWAY_SIGNING_SECRET'), id, 'website-hook-v1', 32);
}

export function sealHook(id, origin, value) {
  hookUrl(origin);
  if (typeof value !== 'string' || value.trim() !== value || value.length < 32 || value.length > 256) {
    throw problem(400, 'Enter a signing secret of 32 to 256 characters without surrounding spaces');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(id), iv);
  cipher.setAAD(Buffer.from(origin));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

export function openHook(site) {
  const data = Buffer.from(site.hook.sealed, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key(site.id), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(site.origin));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
}

// Connect to the checked IP while preserving the registered hostname for TLS.
// Never follow redirects or forward a payment to a private address.
export async function postSiteHook(url, options, { resolveHost = lookup, connect = request } = {}) {
  hookUrl(new URL(url).origin);
  return new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    const req = connect(url, {
      ...options, agent: false, autoSelectFamily: true,
      lookup: (hostname, lookupOptions, callback) => {
        resolveHost(hostname, { all: true }).then(addresses =>
          addresses.filter(({ address }) => ipaddr.parse(address).range() === 'unicast')
        ).then(publicAddresses => {
          if (!publicAddresses.length) return callback(new Error('No public destination'));
          if (lookupOptions.all) callback(null, publicAddresses);
          else callback(null, publicAddresses[0].address, publicAddresses[0].family);
        }, callback);
      }
    }, response => {
      resolve({ ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode, headers: response.headers });
      response.destroy();
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
