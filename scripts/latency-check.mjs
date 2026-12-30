import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reportCredentials, sheetClient } from '../server/sheet-orders.mjs';

const summary = samples => {
  const sorted = samples.slice().sort((a,b)=>a-b);
  const n=sorted.length;
  return {n,median:Math.round((sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2),
    min:Math.round(sorted[0]),max:Math.round(sorted[n-1])};
};

// Write only synthetic data to a temporary tab created by this invocation.
// No order creation, payment state changes, messages or callbacks.
export async function latencyCheck({lookup, probe, env=process.env, client, runs=10}) {
  const call=client || sheetClient(env.GOOGLE_SHEETS_FILE_ID.trim(),reportCredentials(env));
  const title='Probe_'+randomUUID().replaceAll('-','');
  const started=performance.now();
  const created=await call(':batchUpdate',{requests:[{addSheet:{properties:{title,hidden:true,
    gridProperties:{rowCount:runs,columnCount:16}}}}]});
  const tab=created.replies?.[0]?.addSheet?.properties;
  if (tab?.title!==title || !tab.hidden || !Number.isInteger(tab.sheetId)) throw Error('Probe tab unavailable');
  const setupMs=Math.round(performance.now()-started);
  const write=[],read=[],combined=[],orderLookup=[],dbRoundTrip=[];
  try {
    for (let i=0;i<runs;i++) {
      const row=Array.from({length:16},(_,j)=>j===6||j===7?100+i:'example-'+i+'-'+j);
      row[4]=randomUUID();
      const range="'"+title+"'!A"+(i+1)+":P"+(i+1);
      const query=new URLSearchParams({ranges:range,valueRenderOption:'UNFORMATTED_VALUE'});
      const t=performance.now();
      const receipt=await call('/values:batchUpdate',{valueInputOption:'RAW',data:[{range,values:[row]}]});
      const tw=performance.now();
      const result=await call('/values:batchGet?'+query);
      const tr=performance.now();
      if(receipt.totalUpdatedCells!==16 || !isDeepStrictEqual(result.valueRanges?.[0].values?.[0],row))
        throw Error('Probe mismatch');
      write.push(tw-t);read.push(tr-tw);combined.push(tr-t);
      const tdb=performance.now();
      if (await probe()!==true) throw Error('Probe not acknowledged');
      const tlookup=performance.now();
      if (!await lookup()) throw Error('Lookup failed');
      dbRoundTrip.push(tlookup-tdb);orderLookup.push(performance.now()-tlookup);
    }
  } finally {
    await call(':batchUpdate',{requests:[{deleteSheet:{sheetId:tab.sheetId}}]});
  }
  return {setupMs,write:summary(write),read:summary(read),combined:summary(combined),
    orderLookup:summary(orderLookup),dbRoundTrip:summary(dbRoundTrip)};
}
