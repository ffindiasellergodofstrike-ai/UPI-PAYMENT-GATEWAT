import { reportCredentials, sheetClient, syncOrders } from '../server/sheet-orders.mjs';

// Never write provider error bodies, identities, credentials or customer values to logs.
export async function importHistory({env = process.env, client, sync = syncOrders, log = console.info} = {}) {
  try {
    const call = client || sheetClient(env.GOOGLE_SHEETS_FILE_ID.trim(), reportCredentials(env));
    const { sheets } = await call('?fields=sheets(properties(sheetId,title,gridProperties(frozenRowCount)))');
    const tab = sheets.find(s => /^Orders \d{4}-\d{2}$/.test(s.properties.title))?.properties;
    if (!tab || tab.gridProperties.frozenRowCount !== 1) throw Error('Missing prepared tab');
    // Reapply the existing frozen header. This checks edit access even if no orders qualify.
    await call(':batchUpdate', {requests:[{updateSheetProperties:{
      properties:{sheetId:tab.sheetId, gridProperties:{frozenRowCount:1}},
      fields:'gridProperties.frozenRowCount'
    }}]});
    log('Private history write verified');
    const result = await sync({env, client:call});
    if (result.busy) return log('Private history worker already running');
    log('Private history import', JSON.stringify({rows:result.count, pending:!!result.pending}));
  } catch (error) {
    const reason = String(error?.message);
    const safe = /^(Invalid report account|Report account missing|Report API disabled|Report provider returned HTTP \d{3}|Missing prepared tab|Unexpected report header|Invalid export record|Incomplete report write)$/.test(reason);
    log('Private history import deferred', safe ? reason : 'Check report configuration');
  }
}
