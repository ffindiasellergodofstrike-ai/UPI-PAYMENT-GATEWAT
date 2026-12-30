import { randomUUID } from 'node:crypto';
import { exportFile, exportOptions } from './dashboard-export.mjs';
import { dailyExport } from './daily-export.mjs';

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


// A verified Telegram receipt advances only this report's cursor.
export async function archive({ env=process.env, send=deliver, ...deps }={}) {
  const chat=env.TELEGRAM_CHAT_ID?.trim(), bot=env.TELEGRAM_BOT_TOKEN?.trim();
  if (!/^[1-9]\d{0,15}$/.test(chat||'') || !/^\d+:[\w-]{30,}$/.test(bot||'')) return {configured:false};
  return dailyExport('telegram', async (orders, cutoff) => {
    const options=exportOptions({report:'orders',format:'xlsx'});
    const date=new Date(cutoff+19800000-1).toISOString().slice(0,10);
    options.name='Gateway_'+date+'_'+randomUUID().slice(0,8)+'.xlsx';
    const file=await exportFile(orders,options,Date.now());
    if (file.count!==orders.length) throw Error('Incomplete export');
    await send(file,chat,bot);
  }, deps);
}
