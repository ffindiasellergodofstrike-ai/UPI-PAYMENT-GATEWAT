import gateway from '../api/gateway.js';
import { checkMailbox } from '../server/gmail.mjs';
import { orderReader } from './bot-orders.mjs';

// Exercise the actual GET handler in-process. Never forward production keys
// to a deployment URL, print credentials or copy order data to the build log.
export async function checkBot(reference,handler=gateway) {
  const reader=orderReader({fetcher:async(url,options)=>{
    const req={method:'GET',headers:options.headers,query:Object.fromEntries(url.searchParams)};
    let status;
    return handler(req,{
      setHeader(){},
      status(code){status=code;return this;},
      json(body){return Response.json(body,{status});}
    });
  }});
  const first=await reader.all().next();
  if (reference) {
    if (first.done) throw Error('Missing order page');
    const sample=await reader.get(reference);
    if ((await reader.get(sample.id)).id!==sample.id) throw Error('Inconsistent order lookup');
  }
  return true;
}

export async function checkReaders(reference,{mailbox=checkMailbox,bot=checkBot}={}) {
  const probe=async(enabled,fn)=>{
    if (!enabled) return 'off';
    try { return await fn()===true?'ok':'unavailable'; }
    catch(error) {
      const status=error?.gmailStatus ?? error?.status;
      return Number.isInteger(status)?'HTTP '+status:'unavailable';
    }
  };
  const [gmail,orders]=await Promise.all([
    probe(process.env.GMAIL_AUTO_CONFIRM==='true',mailbox),
    probe(!!process.env.GATEWAY_BOT_READ_KEY,()=>bot(reference))
  ]);
  return {gmail,orders};
}
