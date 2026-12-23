import { convert } from 'html-to-text';
import { amountPaise } from './payments.mjs';

const PAYTM = 'com.paytm.business';
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const ignored = /\b(?:refund(?:ed)?|reversal|reversed|settlement|settled|payout|debited|withdrawn|you paid|failed|declined|pending|request(?:ed)?)\b/i;
const amountPattern = '(?:₹\\s*|INR\\s*|Rs\\.?\\s*)([0-9][0-9,]*(?:\\.[0-9]{1,2})?)(?![0-9.])';
const referencePattern = /\b(?:UTR|RRN|UPI\s*(?:ref(?:erence)?|transaction\s*id))\s*(?:no\.?\s*)?[:#-]?\s*(\d{12})\b/i;
const receiptDate = '([a-z]{3})\\s+(\\d{1,2}),\\s+(\\d{4}),\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)';
const receiptAmount = '((?:\\d{1,3}(?:,\\d{3})+|\\d{1,2}(?:,\\d{2})+,\\d{3}|\\d+)(?:\\.\\d{1,2})?)';
const receiptSubject = new RegExp('^Rs\\.\\s*' + receiptAmount + '\\s+paid at\\s+' + receiptDate + '$', 'i');
const receiptId = 'GWP(?:\\s*\\d){14}|[a-f0-9](?:\\s*[a-f0-9]){31}|[a-z0-9][a-z0-9_-]{0,99}';
const receiptRecipient = new RegExp('^In Account of[ \\t]*\\n([^\\n]+)\\n+' + receiptDate + '\\s*\\n+Order ID:[ \\t]*(' + receiptId + ')[ \\t]*$', 'im');
const receiptCredit = new RegExp('^Payment Received\\s+₹\\s*' + receiptAmount + '(?:[ \\t]*[✓✔✅])?[ \\t]*$', 'gim');
function parseAmount(text, hindiCredit = false) {
  if (!text || ignored.test(text) || (!hindiCredit && !/\b(?:received|credited)\b/i.test(text))) return null;
  try {
    const amounts = new Set([...text.matchAll(new RegExp(amountPattern, 'gi'))]
      .map(match => amountPaise(match[1].replaceAll(',', ''))));
    return amounts.size === 1 ? [...amounts][0] : null;
  } catch {
    return null;
  }
}

function reference(text) {
  return text.match(referencePattern)?.[1] ?? null;
}

function checkoutReference(text) {
  const matches = new Set([...text.matchAll(/\bOrder\s+(GWP\d{14}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi)]
    .map(match => match[1].toLowerCase()));
  const reference = matches.size === 1 ? [...matches][0] : null;
  return reference?.startsWith('gwp')
    ? { orderId: null, gatewayReference: reference.toUpperCase() }
    : { orderId: reference };
}

// Paytm for Business uses IST, even on a gateway running in UTC. Preserve the
// precision of the receipt so a late notification cannot move it to a new QR.
function paytmTime(text) {
  const date = /(?:\breceived\s+on\s+)?(\d{1,2})\s+([a-z]{3})\s+(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\b(?:\s+को\s+प्राप्त\s+हुआ)?/gi;
  let receipt = null;
  for (const match of text.matchAll(date)) {
    if (!/^received/i.test(match[0]) && !match[0].endsWith('हुआ')) continue;
    const [, day, month, year, hour, minute, second, period] = match;
    const index = MONTHS.indexOf(month.toLowerCase());
    if (index < 0 || +hour < 1 || +hour > 12 || +minute > 59 || +second > 59) return false;
    const local = Date.UTC(+year, index, +day, +hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0),
      +minute, Number(second ?? 0));
    if (new Date(local).getUTCDate() !== +day) return false;
    const at = local - 330 * 60_000;
    const precision = second === undefined ? 60_000 : 1000;
    if (receipt && Math.floor(receipt.at / 60_000) !== Math.floor(at / 60_000)) return false;
    if (receipt?.precision === 1000 && precision === 1000 && receipt.at !== at) return false;
    if (!receipt || precision < receipt.precision) receipt = { at, precision };
  }
  // Never treat an unreadable explicit date as the time of a later repost.
  if (!receipt && (/\breceived\s+on\s+\d/i.test(text) || /को\s+प्राप्त\s+हुआ/.test(text))) return false;
  return receipt;
}

export function androidAlert(input, device, diagnostic = {}) {
  if (input.packageName !== PAYTM || typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id) ||
      !Number.isSafeInteger(input.postedAt) || typeof input.title !== 'string' || typeof input.text !== 'string') return null;
  const text = (input.title + '\n' + input.text).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  const reject = reason => { diagnostic.reason = reason; return null; };
  const hindi = /से\s+प्राप्त\s+हुआ/.test(text);
  if (/रिफंड|रिफ़ंड|वापस|लंबित|लम्बित|विफल|अनुरोध|भेजे|कटे|नहीं|असफल|सेटलमेंट/.test(text)) {
    return reject('not_credit');
  }
  const amount = parseAmount(text, hindi);
  if (!amount) return reject('not_unique_credit');
  diagnostic.amountPaise = amount;
  if (amount % 100 === 0) return reject('whole_rupees');
  const time = paytmTime(text);
  if ((hindi && !time) || time === false || (time && time.at > input.postedAt + 60_000)) return reject('invalid_payment_time');
  // A minute-only Hindi copy may be posted well after the English receipt.
  // Keep its full uncertainty, especially when the amount was already reused.
  const refined = time && !hindi && time.precision === 60_000 && input.postedAt >= time.at && input.postedAt < time.at + time.precision;
  return {
    source: 'android', eventId: device + ':' + input.id, amountPaise: amount, reference: reference(text),
    ...checkoutReference(text), postedAt: input.postedAt,
    ...(time && { paymentAt: time.at, paymentPrecisionMs: time.precision }),
    occurredAt: refined || !time ? input.postedAt : time.at,
    precisionMs: refined || !time ? 1 : time.precision, postTimeOnly: !time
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

function messageText(part, type = 'text/plain') {
  if (part.mimeType === type && part.body?.data) {
    return Buffer.from(part.body.data.slice(0, 128_000), 'base64url').toString('utf8').slice(0, 90_000);
  }
  if (/^multipart\//i.test(part.mimeType ?? '')) {
    return (part.parts || []).map(child => messageText(child, type)).filter(Boolean).join('\n').slice(0, 90_000);
  }
  return '';
}

function receiptTime([month, day, year, hour, minute, period]) {
  const index = MONTHS.indexOf(month.toLowerCase());
  if (index < 0 || +year < 2000 || +day < 1 || +hour < 1 || +hour > 12 || +minute > 59) return null;
  const local = Date.UTC(+year, index, +day, +hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0), +minute);
  return new Date(local).getUTCMonth() === index ? local - 330 * 60_000 : null;
}

function paytmEmailReceipt(message, subject, plain, receivedAt, merchant) {
  if (!merchant?.trim()) return null;
  const html = plain ? '' : messageText(message.payload, 'text/html');
  const raw = plain || convert(html, {
    wordwrap: false,
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'td', format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } }
    ]
  });
  const body = raw.split(/\r?\n/).map(line => line.trim().replace(/[ \u00a0\t]+/g, ' ')).filter(Boolean).join('\n');
  const credits = [...body.matchAll(receiptCredit)];
  const recipients = [...body.matchAll(new RegExp(receiptRecipient, 'gim'))];
  if (credits.length !== 1 || recipients.length !== 1 || !/^From\s+[^\n]*\bUPI\b[^\n]*$/im.test(body)) return null;
  const [, account, ...receipt] = recipients[0];
  if (account.toLowerCase() !== merchant.trim().replace(/\s+/g, ' ').toLowerCase()) return null;
  const occurredAt = receiptTime(subject.slice(2));
  if (occurredAt === null || receiptTime(receipt) !== occurredAt || receivedAt < occurredAt) return null;
  try {
    const amount = amountPaise(subject[1].replaceAll(',', ''));
    if (amount !== amountPaise(credits[0][1].replaceAll(',', ''))) return null;
    return {
      source: 'gmail', eventId: message.id, amountPaise: amount, occurredAt,
      precisionMs: Math.min(60_000, receivedAt - occurredAt + 1), paytmReceiptId: receipt[6].replace(/\s+/g, '').toLowerCase()
    };
  } catch {
    return null;
  }
}

export function gmailAlert(message, allowedSenders, paytmMerchant) {
  const headers = message.payload?.headers ?? [];
  const header = name => headers.find(item => item.name.toLowerCase() === name)?.value ?? '';
  const sender = senderAddress(header('from'));
  const authentication = headers.filter(item => item.name.toLowerCase() === 'authentication-results' &&
    /^mx\.google\.com\s*;/i.test(item.value.trim()));
  if (!allowedSenders.includes(sender) || headers.filter(item => item.name.toLowerCase() === 'from').length !== 1 ||
      authentication.length !== 1 || !googleDmarcPass(authentication[0].value, sender.split('@')[1])) return null;
  const receivedAt = Number(message.internalDate);
  if (!Number.isSafeInteger(receivedAt) || !/^[\w-]+$/.test(message.id ?? '')) return null;
  const subject = header('subject').trim();
  const body = messageText(message.payload || {});
  const paytmSubject = subject.match(receiptSubject);
  if (paytmSubject) return paytmEmailReceipt(message, paytmSubject, body, receivedAt, paytmMerchant);
  const text = subject + '\n' + body.slice(0, 16_000);
  const amount = parseAmount(text);
  const references = new Set([...text.matchAll(new RegExp(referencePattern, 'gi'))]
    .map(match => match[1]));
  const utr = references.size === 1 ? [...references][0] : null;
  const explicitTime = paytmTime(text);
  if (explicitTime === false) return null;
  const occurredAt = explicitTime?.at ?? receivedAt;
  if (!amount || !utr || occurredAt > receivedAt + 60_000) return null;
  return {
    source: 'gmail', eventId: message.id, amountPaise: amount, reference: utr,
    ...checkoutReference(text), occurredAt, precisionMs: explicitTime?.precision ?? 1,
    postTimeOnly: !explicitTime
  };
}
