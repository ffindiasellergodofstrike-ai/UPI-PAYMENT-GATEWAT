import { amountPaise } from './payments.mjs';

const PAYTM = 'com.paytm.business';
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const ignored = /\b(?:refund(?:ed)?|reversal|reversed|settlement|settled|payout|debited|withdrawn|you paid|failed|declined|pending|request(?:ed)?)\b/i;
const amountPattern = '(?:₹\\s*|INR\\s*|Rs\\.?\\s*)([0-9][0-9,]*(?:\\.[0-9]{1,2})?)(?![0-9.])';
function parseAmount(text) {
  if (!text || ignored.test(text) || !/\b(?:received|credited)\b/i.test(text)) return null;
  try {
    const amounts = new Set([...text.matchAll(new RegExp(amountPattern, 'gi'))]
      .map(match => amountPaise(match[1].replaceAll(',', ''))));
    return amounts.size === 1 ? [...amounts][0] : null;
  } catch {
    return null;
  }
}

function reference(text) {
  return text.match(/\b(?:UTR|RRN|UPI\s*(?:ref(?:erence)?|transaction\s*id))\s*(?:no\.?\s*)?[:#-]?\s*(\d{12})\b/i)?.[1] ?? null;
}

function checkoutReference(text) {
  const matches = new Set([...text.matchAll(/\bOrder\s+([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi)]
    .map(match => match[1].toLowerCase()));
  return matches.size === 1 ? [...matches][0] : null;
}

function paytmTime(text) {
  const parsed = text.match(/\breceived\s+on\s+(\d{1,2})\s+([a-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)\b/i);
  if (!parsed) return null;
  const [, day, month, year, hour, minute, period] = parsed;
  const monthIndex = MONTHS.indexOf(month.toLowerCase());
  if (monthIndex < 0 || +hour < 1 || +hour > 12 || +minute > 59) return null;
  const local = Date.UTC(+year, monthIndex, +day, +hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0), +minute);
  return new Date(local).getUTCDate() === +day ? local - 330 * 60_000 : null;
}

export function androidAlert(input, device) {
  if (input.packageName !== PAYTM || typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id) ||
      !Number.isSafeInteger(input.postedAt) || typeof input.title !== 'string' || typeof input.text !== 'string') return null;
  const text = input.title + '\n' + input.text;
  const amount = parseAmount(text);
  if (!amount || amount % 100 === 0) return null;
  const time = paytmTime(text);
  // The signed post time resolves Paytm's rounded minute when the timestamps agree.
  const refined = time !== null && input.postedAt >= time && input.postedAt < time + 60_000;
  return {
    source: 'android', eventId: device + ':' + input.id, amountPaise: amount, reference: reference(text),
    orderId: checkoutReference(text), occurredAt: refined || time === null ? input.postedAt : time,
    precisionMs: refined || time === null ? 1 : 60_000, postTimeOnly: time === null
  };
}

function senderAddress(value) {
  return (value.match(/<([^<>]+)>\s*$/)?.[1] ?? value).trim().toLowerCase();
}

function googleDmarcPass(value, domain) {
  if (!/^mx\.google\.com\s*;/i.test(value.trim())) return false;
  const pass = value.match(/(?:^|;)\s*dmarc=pass\b[^;]*?\bheader\.from=([a-z0-9.-]+)(?=\s|;|$)/i);
  return pass?.[1].toLowerCase() === domain;
}

function plainText(part) {
  if (part.mimeType === 'text/plain' && part.body?.data) return Buffer.from(part.body.data, 'base64url').toString('utf8').slice(0, 16_000);
  return (part.parts || []).map(plainText).filter(Boolean).join('\n').slice(0, 16_000);
}

export function gmailAlert(message, allowedSenders) {
  const headers = message.payload?.headers ?? [];
  const header = name => headers.find(item => item.name.toLowerCase() === name)?.value ?? '';
  const sender = senderAddress(header('from'));
  if (!allowedSenders.includes(sender) || !googleDmarcPass(header('authentication-results'), sender.split('@')[1])) return null;
  const text = header('subject') + '\n' + plainText(message.payload || {});
  const amount = parseAmount(text);
  const utr = reference(text);
  const receivedAt = Number(message.internalDate);
  const explicitTime = paytmTime(text);
  const occurredAt = explicitTime ?? receivedAt;
  if (!amount || !utr || !Number.isSafeInteger(receivedAt) || occurredAt > receivedAt + 60_000 || !/^[\w-]+$/.test(message.id ?? '')) return null;
  return { source: 'gmail', eventId: message.id, amountPaise: amount, reference: utr, orderId: checkoutReference(text), occurredAt, precisionMs: explicitTime === null ? 1 : 60_000 };
}
