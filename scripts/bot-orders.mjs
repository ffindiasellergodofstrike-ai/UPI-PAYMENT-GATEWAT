// Node 20+, server only. Configure GATEWAY_BOT_READ_KEY on the bot server.
// Only this merchant's gateway should receive the bearer key.
import { pathToFileURL } from 'node:url';

const endpoint = 'https://upi-payment-gatewat-lac.vercel.app/api/gateway';

export function orderReader({key=process.env.GATEWAY_BOT_READ_KEY, fetcher=fetch}={}) {
  if (typeof key!=='string' || key.length<32) throw Error('Set the read-only bot key on the server');
  async function read(params) {
    const url=new URL(endpoint);
    url.search=new URLSearchParams({action:'bot-orders', ...params});
    const response=await fetcher(url,{
      headers:{authorization:'Bearer '+key}, redirect:'error', cache:'no-store',
      signal:AbortSignal.timeout(12000)
    });
    if (!response.ok) throw Object.assign(Error('Order lookup returned HTTP '+response.status),{status:response.status});
    return response.json();
  }
  return {
    async get(id) {
      if (typeof id!=='string'||!(/^(GWP\d{14}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(id))) {
        throw Error('Use a GWP order number or UUID');
      }
      const order=await read({id});
      if (!order?.id || (order.id!==id && order.gatewayReference!==id)) throw Error('Order lookup mismatch');
      return order;
    },
    async *all() {
      let cursor;
      const seen=new Set();
      do {
        const data=await read({limit:'100',...(cursor && {cursor})});
        if (!Array.isArray(data?.orders)||data.orders.length>100) throw Error('Invalid order page');
        cursor=data.nextCursor;
        if (cursor!==null) {
          if (!data.orders.length || typeof cursor!=='string' || !cursor || seen.has(cursor)) throw Error('Invalid order cursor');
          seen.add(cursor);
        }
        for (const order of data.orders) {
          if (!order?.id) throw Error('Order ID missing');
          yield order;
        }
      } while (cursor);
    }
  };
}

// CLI prints only a count for a full scan or payment status for one order.
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const reader=orderReader();
    if (process.argv[2]) {
      const {status,payableAmount,currency}=await reader.get(process.argv[2]);
      console.log(JSON.stringify({status,payableAmount,currency}));
    } else {
      let count=0;
      for await (const order of reader.all()) count++;
      console.log(JSON.stringify({count}));
    }
  } catch (error) {
    console.error(error.status ? 'Order reader returned HTTP '+error.status : 'Cannot read orders. Check the server key, order ID and connection.');
    process.exitCode=1;
  }
}
