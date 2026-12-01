import { gmailAlert } from './alerts.mjs';
import { digest } from './payments.mjs';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';

async function json(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error('Gmail request failed (' + response.status + ')');
  return response.json();
}

export async function pollGmail(store, now = Date.now(), fetcher = fetch) {
  const refreshToken = process.env.GMAIL_REFRESH_TOKEN;
  if (!refreshToken) return { enabled: false };
  const clientId = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  const senders = (process.env.GMAIL_ALERT_SENDERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (!clientId || !clientSecret || !senders.length || senders.some(s => !/^[\w.+-]+@[\w.-]+$/.test(s))) {
    throw new Error('Gmail settings incomplete');
  }

  const label = process.env.GMAIL_ALERT_LABEL_ID;
  if (label && !/^[\w-]+$/.test(label)) throw new Error('Invalid Gmail label ID');
  const deadline = Date.now() + 23_000;
  const token = await json(fetcher, 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken })
  });
  if (!token.access_token) throw new Error('Gmail access token missing');
  const headers = { authorization: 'Bearer ' + token.access_token };
  const state = await store.snapshot();
  const known = state?.alerts || {};
  const after = Math.floor((now - 86_400_000) / 1000);
  let pageToken;
  let observed = 0;
  let fetched = 0;
  for (let page = 0; page < 5; page++) {
    const url = new URL(API);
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
        json(fetcher, API + '/' + id + '?format=full', { headers })
      ));
      const results = await store.observeBatch(full.map(message => ({
        source: 'gmail', eventId: message.id, evidence: gmailAlert(message, senders)
      })), now);
      fetched += full.length;
      observed += results.filter(outcome => outcome.orderId).length;
    }
    pageToken = listing.nextPageToken;
    if (!pageToken) break;
  }
  return { enabled: true, fetched, observed, scanLimited: Boolean(pageToken) };
}
