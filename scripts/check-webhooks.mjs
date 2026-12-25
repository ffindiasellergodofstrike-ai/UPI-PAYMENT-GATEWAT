// Read-only production diagnostic. Never print site identifiers or key material.
import { get } from '../server/database.mjs';
import { openHook, hookUrl } from '../server/site-hooks.mjs';
if (process.env.VERCEL_ENV === 'production') {
  try {
    const sites = Object.values(await get('checkoutV2/sites') ?? {});
    const target = sites.filter(s => s.origin === "https://www.codashop.online");
    console.log("Webhook readiness target", target.length, "registered", target.filter(s => s.hook?.enabled).length, "enabled");
    const enabled = sites.filter(s => s.hook?.enabled);
    const ready = enabled.filter(s => {
      try { return s.active && hookUrl(s.origin) && Boolean(openHook(s)); }
      catch { return false; }
    });
    console.log('Webhook readiness', sites.length, 'registered', enabled.length, 'enabled', ready.length, 'active and readable');
  } catch { console.log('Webhook readiness unavailable'); }
}
