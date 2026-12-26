// Read-only production diagnostic. Never print site identifiers or key material.
import { openHook, hookUrl } from '../server/site-hooks.mjs';
import { paymentStore } from '../server/payments.mjs';
if (process.env.VERCEL_ENV === 'production') {
  try {
    const sites = Object.values(await paymentStore({}).sites() ?? {});
    const enabled = sites.filter(s => s.hook?.enabled);
    const ready = enabled.filter(s => {
      try { return s.active && hookUrl(s.origin) && Boolean(openHook(s)); }
      catch { return false; }
    });
    console.log('Webhook readiness', JSON.stringify({ registered:sites.length,
      active:sites.filter(s=>s.active).length, enabled:enabled.length, readable:ready.length }));
  } catch { console.log('Webhook readiness unavailable'); }
}
