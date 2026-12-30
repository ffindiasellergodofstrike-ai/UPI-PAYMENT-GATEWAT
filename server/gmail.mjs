import { OAuth2Client } from 'google-auth-library';
import { gmailAlert } from './alerts.mjs';
import { digest, problem } from './payments.mjs';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const google = new OAuth2Client();

async function json(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw Object.assign(new Error('Gmail request failed (' + response.status + ')'), { gmailStatus: response.status });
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
  return String(notification.historyId);
}

async function mailboxProfile(fetcher, headers) {
  const profile = await json(fetcher, API + '/profile', { headers });
  if (!/^\d+$/.test(profile.historyId) || (process.env.GMAIL_MAILBOX &&
      profile.emailAddress?.toLowerCase() !== process.env.GMAIL_MAILBOX.toLowerCase())) {
    throw new Error('Unexpected Gmail profile');
  }
  return profile;
}

// A production readiness check should never trigger a scan or move its cursor.
export async function checkMailbox(fetcher = fetch) {
  await mailboxProfile(fetcher, await gmailHeaders(fetcher));
  return true;
}

// Capture a history watermark BEFORE listing messages. New arrivals during
// pagination are picked up by history.list after the last bootstrap page.
async function pageOfMail(cursor, senders, label, headers, fetcher, now, sync) {
  const history = Boolean(cursor.since);
  if (sync && !history && !cursor.after) {
    const profile = await mailboxProfile(fetcher, headers);
    cursor = { watermark: profile.historyId, after: Math.floor((now - 86_400_000) / 1000),
      before: Math.floor(now / 1000) + 1 };
    await sync.save(cursor);
  }
  const url = new URL(API + (history ? '/history' : '/messages'));
  if (history) {
    url.searchParams.set('startHistoryId', cursor.since);
    url.searchParams.append('historyTypes', 'messageAdded');
    if (label) {
      url.searchParams.append('historyTypes', 'labelAdded');
      url.searchParams.set('labelId', label);
    }
  } else {
    const before = cursor.before ? ' before:' + cursor.before : '';
    url.searchParams.set('q', 'after:' + cursor.after + before + ' {' + senders.map(s => 'from:' + s).join(' ') + '}');
    if (label) url.searchParams.set('labelIds', label);
  }
  if (cursor.page) url.searchParams.set('pageToken', cursor.page);
  url.searchParams.set('maxResults', '40');
  const data = await json(fetcher, url, { headers });
  const ids = new Set();
  if (history) {
    if (!/^\d+$/.test(data.historyId)) throw new Error('Missing Gmail history ID');
    for (const change of data.history || []) {
      for (const item of change.messagesAdded || []) ids.add(item.message.id);
      for (const item of change.labelsAdded || []) {
        if (label && item.labelIds?.includes(label)) ids.add(item.message.id);
      }
    }
  } else {
    for (const message of data.messages || []) ids.add(message.id);
  }
  const page = data.nextPageToken;
  if (page && page === cursor.page) throw new Error('Repeated Gmail page token');
  const next = page ? { ...cursor, page } : { since: history ? data.historyId : cursor.watermark };
  return { ids: [...ids], next, more: Boolean(page || cursor.watermark) };
}

export async function pollGmail(store, now = Date.now(), fetcher = fetch, onVerified, target, sync) {
  if (!process.env.GMAIL_REFRESH_TOKEN) {
    if (sync) throw new Error('Missing Gmail credentials');
    return { enabled: false };
  }
  const senders = (process.env.GMAIL_ALERT_SENDERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (!senders.length || senders.some(s => !/^[\w.+-]+@[\w.-]+$/.test(s))) throw new Error('Gmail settings incomplete');
  const label = configuredLabel();
  const merchant = process.env.GMAIL_PAYTM_MERCHANT_NAME || process.env.PAYTM_PAYEE_NAME;
  const deadline = Date.now() + 23000;
  const headers = await gmailHeaders(fetcher);
  // Explicit scans without a sync worker (including old targeted callers)
  // have no history cursor. Keep the search window stable across pages.
  let cursor = sync?.cursor || { after: Math.floor((target ? target.createdAt - 1000 : now - 86400000) / 1000) };
  let known;
  let observed = 0, fetched = 0, reset = false;
  const result = scanLimited => ({ enabled: true, fetched, observed, scanLimited });
  while (Date.now() < deadline) {
    let listing;
    try {
      listing = await pageOfMail(cursor, senders, label, headers, fetcher, now, sync);
    } catch (error) {
      if (!sync || reset || !((cursor.since && error.gmailStatus === 404) ||
          (cursor.page && error.gmailStatus === 400))) throw error;
      reset = true;
      cursor = {};
      await sync.save(cursor);
      continue;
    }
    if (listing.ids.length && store.knownAlerts) {
      known = await store.knownAlerts(listing.ids.map(id=>digest('gmail:'+id)));
    } else if (listing.ids.length) known ??= { ...await store.alerts() };
    if (onVerified && store.pendingWebhookIds) {
      const previous = listing.ids.map(id => known[digest('gmail:' + id)])
        .filter(result => result?.result === 'succeeded' && result.eventId && (!target || result.orderId === target.id));
      if (previous.length) {
        const pending = await store.pendingWebhookIds([...new Set(previous.map(result => result.eventId))], now);
        if (pending.length) await onVerified(pending);
      }
    }
    const ids = listing.ids.filter(id => /^[\w-]+$/.test(id) && !known[digest('gmail:' + id)]);
    for (let i = 0; i < ids.length; i += 8) {
      if (Date.now() >= deadline) return result(true);
      const group = ids.slice(i, i + 8);
      if (sync && !await sync.reserve(group.length)) return result(true);
      const full = await Promise.all(group.map(async id => {
        try {
          const message = await json(fetcher, API + '/messages/' + id + '?format=full', { headers });
          if (message.id !== id) throw new Error('Gmail message ID mismatch');
          return message;
        } catch (error) {
          if (error.gmailStatus !== 404) throw error;
          // Deleted after listing. Never create payment evidence for it.
          console.warn('Gmail receipt unavailable after listing');
          return null;
        }
      }));
      const events = full.filter(Boolean).map(message => ({
        source: 'gmail', eventId: message.id, evidence: gmailAlert(message, senders, merchant)
      })).filter(({ evidence }) => !target || (target.gatewayReference &&
        (evidence?.gatewayReference ?? evidence?.paytmReceiptId?.toUpperCase()) === target.gatewayReference));
      const results = events.length ? await store.observeBatch(events, now) : [];
      for (const event of events) known[digest('gmail:' + event.eventId)] = true;
      fetched += full.length;
      observed += results.filter(outcome => outcome.orderId).length;
      const eventIds = results.filter(outcome => outcome.result === 'succeeded' && outcome.eventId).map(outcome => outcome.eventId);
      if (eventIds.length && onVerified) await onVerified([...new Set(eventIds)]);
    }
    cursor = listing.next;
    if (sync) await sync.save(cursor);
    if (!listing.more) return result(false);
  }
  return result(true);
}
