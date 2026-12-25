import { OAuth2Client } from 'google-auth-library';
import { gmailAlert } from './alerts.mjs';
import { digest, problem } from './payments.mjs';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const google = new OAuth2Client();

async function json(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error('Gmail request failed (' + response.status + ')');
  return response.json();
}

async function gmailHeaders(fetcher) {
  const refreshToken = process.env.GMAIL_REFRESH_TOKEN;
  const clientId = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  if (!clientId || !clientSecret || !refreshToken) throw new Error('Gmail settings incomplete');
  const token = await json(fetcher, 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken })
  });
  if (!token.access_token) throw new Error('Gmail access token missing');
  return { authorization: 'Bearer ' + token.access_token };
}

function configuredLabel() {
  const label = process.env.GMAIL_ALERT_LABEL_ID;
  if (label && !/^[\w-]+$/.test(label)) throw new Error('Invalid Gmail label ID');
  return label;
}

export async function watchGmail(fetcher = fetch) {
  const topicName = process.env.GMAIL_PUBSUB_TOPIC;
  if (!topicName) return { enabled: false };
  if (!/^projects\/[a-z\d-]+\/topics\/[\w.%~+-]+$/i.test(topicName)) throw new Error('Invalid Gmail Pub/Sub topic');
  const label = configuredLabel();
  const headers = await gmailHeaders(fetcher);
  const result = await json(fetcher, API + '/watch', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ topicName, ...(label && { labelIds: [label], labelFilterBehavior: 'include' }) })
  });
  return { enabled: true, expiresAt: Number(result.expiration) };
}

export async function requireGmailPush(req, data, verifier = google) {
  const { GMAIL_PUBSUB_AUDIENCE: audience, GMAIL_PUBSUB_SERVICE_ACCOUNT: serviceAccount,
    GMAIL_PUBSUB_SUBSCRIPTION: subscription, GMAIL_MAILBOX: mailbox } = process.env;
  if (!audience || !serviceAccount || !subscription || !mailbox || !process.env.GMAIL_REFRESH_TOKEN) {
    throw problem(503, 'Gmail push is not configured');
  }
  const token = typeof req.headers.authorization === 'string' && req.headers.authorization.match(/^Bearer ([\w.-]+)$/)?.[1];
  let identity;
  try {
    if (token) identity = (await verifier.verifyIdToken({ idToken: token, audience })).getPayload();
  } catch {
    throw problem(401, 'Invalid Gmail push credentials');
  }
  if (identity?.email !== serviceAccount || identity.email_verified !== true) throw problem(401, 'Invalid Gmail push credentials');
  if (data.subscription !== subscription || typeof data.message?.data !== 'string') throw problem(400, 'Invalid Gmail push message');
  let notification;
  try { notification = JSON.parse(Buffer.from(data.message.data, 'base64').toString('utf8')); }
  catch { throw problem(400, 'Invalid Gmail push message'); }
  if (typeof notification?.emailAddress !== 'string' || notification.emailAddress.toLowerCase() !== mailbox.toLowerCase() ||
      !/^\d+$/.test(notification.historyId ?? '')) throw problem(400, 'Invalid Gmail push mailbox or history ID');
}

export async function pollGmail(store, now = Date.now(), fetcher = fetch, onVerified, target) {
  if (!process.env.GMAIL_REFRESH_TOKEN) return { enabled: false };
  const senders = (process.env.GMAIL_ALERT_SENDERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (!senders.length || senders.some(s => !/^[\w.+-]+@[\w.-]+$/.test(s))) throw new Error('Gmail settings incomplete');
  const label = configuredLabel();
  const merchant = process.env.GMAIL_PAYTM_MERCHANT_NAME || process.env.PAYTM_PAYEE_NAME;
  const deadline = Date.now() + 23_000;
  const headers = await gmailHeaders(fetcher);
  const known = await store.alerts() || {};
  const after = Math.floor((target ? target.createdAt - 1000 : now - 86_400_000) / 1000);
  let pageToken;
  let observed = 0;
  let fetched = 0;
  for (let page = 0; page < 5; page++) {
    const url = new URL(API + '/messages');
    url.searchParams.set('q', 'after:' + after + ' {' + senders.map(s => 'from:' + s).join(' ') + '}');
    if (label) url.searchParams.set('labelIds', label);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    url.searchParams.set('maxResults', '50');
    if (Date.now() >= deadline) return { enabled: true, fetched, observed, scanLimited: true };
    const listing = await json(fetcher, url, { headers });
    const messages = (listing.messages || []).filter(({ id }) => /^[\w-]+$/.test(id) && !known[digest('gmail:' + id)]);
    for (let i = 0; i < messages.length; i += 8) {
      if (Date.now() >= deadline) return { enabled: true, fetched, observed, scanLimited: true };
      const full = await Promise.all(messages.slice(i, i + 8).map(({ id }) =>
        json(fetcher, API + '/messages/' + id + '?format=full', { headers })
      ));
      const events = full.map(message => ({
        source: 'gmail', eventId: message.id, evidence: gmailAlert(message, senders, merchant)
      })).filter(({ evidence }) => !target || (target.gatewayReference &&
        (evidence?.gatewayReference ?? evidence?.paytmReceiptId?.toUpperCase()) === target.gatewayReference));
      const results = events.length ? await store.observeBatch(events, now) : [];
      fetched += full.length;
      observed += results.filter(outcome => outcome.orderId).length;
      const eventIds = results.filter(outcome => outcome.result === 'succeeded' && outcome.eventId).map(outcome => outcome.eventId);
      if (eventIds.length && onVerified) await onVerified([...new Set(eventIds)]);
    }
    pageToken = listing.nextPageToken;
    if (!pageToken) break;
  }
  return { enabled: true, fetched, observed, scanLimited: Boolean(pageToken) };
}
