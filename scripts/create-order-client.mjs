// Import once per storefront server process. Never send the site key to a browser.
import { setTimeout as sleep } from 'node:timers/promises';

export function createOrderClient({origin, siteKey, fetcher=fetch, concurrency=24}) {
  const url=new URL('/api/gateway?action=create',origin);
  if (url.protocol!=='https:' || !siteKey || !Number.isInteger(concurrency) || concurrency<1 || concurrency>64)
    throw Error('Invalid gateway client configuration');
  const waiting=[];
  let active=0;
  return async function create(key, order) {
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(key || '')) throw Error('A stable checkout key is required');
    const body=JSON.stringify(order);
    const deadline=Date.now()+45000;
    if (active<concurrency) active++;
    else {
      if (waiting.length>=1600) throw Error('Checkout queue full. Retry with the same key.');
      await new Promise(resolve=>waiting.push(resolve));
    }
    try {
      for (let attempt=0;attempt<3;attempt++) {
        const left=deadline-Date.now();
        if (left<=0) break;
        let delay=300*2**attempt+Math.random()*450;
        try {
          const response=await fetcher(url.href,{method:'POST',redirect:'error',
            headers:{authorization:'Bearer '+siteKey,'content-type':'application/json','idempotency-key':key},
            signal:AbortSignal.timeout(Math.min(left,25000)),body});
          if (![429,502,503,504].includes(response.status) || attempt===2) return response;
          const hint=response.headers.get('retry-after');
          if (hint) delay=Math.max(delay,/^\d+$/.test(hint)?Number(hint)*1000:(Date.parse(hint)||0)-Date.now());
          if (delay>=deadline-Date.now()) return response;
          await response.body?.cancel();
        } catch(error) {
          if (attempt===2 || !(error instanceof TypeError || error.name==='TimeoutError')) throw error;
        }
        await sleep(delay);
      }
      throw Error('Checkout timed out. Retry with the same key.');
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
    }
  };
}
