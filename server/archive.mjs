import { randomUUID } from 'node:crypto';
import { exportFile, exportOptions } from './dashboard-export.mjs';
import { request } from './database.mjs';
import { rpc } from './storage.mjs';

export async function deliver(file, chat, token, fetcher=fetch) {
  const form=new FormData();
  form.set('chat_id',chat);
  form.set('document',new Blob([file.data],{type:file.type}),file.name);
  const response=await fetcher('https://api.telegram.org/bot'+token+'/sendDocument',{
    method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(18000)
  });
  if (!response.ok) throw Error('Upload unavailable');
  const answer=await response.json();
  const msg=answer?.result;
  if (answer?.ok!==true || msg?.chat?.type!=='private' || String(msg.chat.id)!==chat ||
      !Number.isSafeInteger(msg.message_id) || msg.message_id<=0 || !msg.document?.file_id ||
      msg.document.file_size!==file.data.length || msg.document.file_name!==file.name)
    throw Error('Missing document receipt');
  return msg.message_id;
}

// Replay only the exact paths committed in the deletion manifest. The original
// checkoutV2 tree is a frozen migration snapshot, never the active ledger.
export async function eraseCopies(rows, patch=request) {
  const edits=[{}, {}, {}, {}];
  for (const [bucket,id] of rows) {
    if (!['orders','outbox','alerts','gatewayOrders','idempotency'].includes(bucket) ||
        !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw Error('Unexpected archive path');
    edits[1]['checkoutV2/'+bucket+'/'+id]=null;
    if (bucket==='orders') {
      edits[1]['pending/'+id]=null;
      edits[2]['success/'+id]=null;
    }
    if (bucket==='outbox') edits[3]['delivery/'+id]=null;
  }
  await Promise.all(edits.slice(1).map(async(data,i)=>{
    if (Object.keys(data).length) await patch('',{index:i+1,method:'PATCH',data});
  }));
}

export async function archive({env=process.env,call=rpc,send=deliver,erase=eraseCopies}={}) {
  const token=randomUUID();
  const phase=(phase,extra={})=>call('archive',{phase,token,...extra});
  const state=await phase('start');
  if (state.busy) return {busy:true};
  try {
    if (state.pending) {
      await erase(state.pending);
      await phase('ack');
    }
    const chat=env.TELEGRAM_CHAT_ID?.trim(), bot=env.TELEGRAM_BOT_TOKEN?.trim();
    if (!/^[1-9]\d{0,15}$/.test(chat||'') || !/^\d+:[\w-]{30,}$/.test(bot||'')) return {configured:false};
    const orders=await phase('select');
    if (!Array.isArray(orders)) throw Error('Invalid selection');
    if (!orders.length) return {count:0};
    const now=Date.now();
    const options=exportOptions({report:'orders',format:'xlsx'});
    options.name='Gateway_'+new Date(now+19800000).toISOString().slice(0,10)+'_'+token.slice(0,8)+'.xlsx';
    const file=await exportFile(orders,options,now);
    const manifest=orders.map(o=>o.id).sort();
    if (file.count!==orders.length || new Set(manifest).size!==orders.length) throw Error('Incomplete export');
    const messageId=await send(file,chat,bot);
    const paths=await phase('sent',{manifest,messageId});
    await erase(paths);
    await phase('ack');
    return {count:orders.length};
  } finally {
    await phase('release');
  }
}
