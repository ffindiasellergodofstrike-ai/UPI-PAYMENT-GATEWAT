import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { syncMailbox } from '../server/backups.mjs';
import { transaction } from '../server/database.mjs';
import { paymentStore, reserve } from '../server/payments.mjs';

const paytmReceiptAt = Date.parse('2026-12-22T22:24:00+05:30');
const paytmSender = 'receipts@paytm.example';

function paytmReceipt({ subjectAmount = '1.07', bodyAmount = '1.07', id = 'mail-paytm-1', html = false, paytmId = 'MOB27ec35f3382253d',
  merchant = 'GARENA STORE', source = 'BHIM UPI 9918XX@mbk', receivedAt = paytmReceiptAt + 28_000 } = {}) {
  const lines = [
    'Paytm For Business #PaytmKaro', 'Payment Received', '₹ ' + bodyAmount, 'Rupee One only',
    'It will settle to your bank by 7 am tomorrow. Visit b.paytm.me for details.',
    'Transaction Count #4', 'From', source, 'In Account of', merchant,
    'Dec 22, 2026, 10:24 PM', 'Order ID: ' + paytmId,
    'Never Share your Card number, CVV, PIN, OTP, or Passcode.'
  ];
  const body = html ? '<html><body><table>' + lines.map(line =>
    '<tr><td>' + line.replace('₹', '&#8377;') + '</td></tr>').join('') + '</table></body></html>' : lines.join('\r\n');
  return { id, internalDate: String(receivedAt), payload: {
    mimeType: html ? 'text/html' : 'text/plain', body: { data: Buffer.from(body).toString('base64url') },
    headers: [{ name: 'From', value: paytmSender }, { name: 'Subject', value: 'Rs. ' + subjectAmount + ' paid at Dec 22, 2026, 10:24 PM' },
      { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=paytm.example' }]
  } };
}

Object.assign(process.env, {
  GMAIL_MAILBOX:'shop@example.test', GMAIL_REFRESH_TOKEN:'mock', GMAIL_CLIENT_ID:'mock',
  GMAIL_CLIENT_SECRET:'mock', GMAIL_ALERT_SENDERS:paytmSender, GMAIL_ALERT_LABEL_ID:'receipts',
  GMAIL_PAYTM_MERCHANT_NAME:'GARENA STORE'
});

function fixture(count) {
  const ledger = {};
  const config = { account:'test', gmailAutoConfirm:true, webhookUrl:'https://test.example' };
  const messages = Array.from({length:count}, (_,i) => {
    const id = 'order-' + i;
    reserve(ledger, { id, key:id, reference:id, amount:107, now:paytmReceiptAt-1000,
      gatewayNumber:i, fingerprint:id, account:config.account });
    return paytmReceipt({ id:String(i), paytmId:ledger.orders[id].gatewayReference, html:i%2===0 });
  });
  const store = paymentStore(config, {
    async get(path) {
      if (path==='checkoutV2/alerts') return structuredClone(ledger.alerts);
      assert.match(path,/^checkoutV2\/outbox\//);
      return structuredClone(ledger.outbox[path.split('/').at(-1)]);
    },
    async transaction(path,mutate) {
      assert.equal(path,'checkoutV2');
      return { value:mutate(ledger) ?? ledger };
    }
  });
  let state, time = paytmReceiptAt + 30000;
  const pending = [], notifications = [], reads = [];
  const options = {
    clock:()=>time,
    async write(path, mutate) {
      assert.ok(path.startsWith('gmailSync/'));
      const next = mutate(structuredClone(state));
      if (next !== undefined) state = JSON.parse(JSON.stringify(next));
      return {changed:next!==undefined,value:structuredClone(state)};
    },
    async publish(topic,data,opts) {
      assert.equal(topic,'gmail-backups');
      assert.deepEqual(data,{kind:'mailbox'});
      pending.push(opts.delaySeconds);
    },
    async fetcher(target) {
      const u = new URL(target);
      if (u.hostname==='oauth2.googleapis.com') return Response.json({access_token:'mock'});
      assert.equal(u.hostname,'gmail.googleapis.com');
      if (u.pathname.endsWith('/profile')) return Response.json({historyId:'100',emailAddress:process.env.GMAIL_MAILBOX});
      if (u.pathname.endsWith('/history')) return Response.json({historyId:'101'});
      if (u.pathname.endsWith('/messages')) {
        const offset = Number(u.searchParams.get('pageToken')||0);
        const next = offset+Number(u.searchParams.get('maxResults'));
        return Response.json({ messages:messages.slice(offset,next).map(m=>({id:m.id})),
          nextPageToken:next<count?String(next):undefined });
      }
      const id = u.pathname.split('/').at(-1);
      reads.push({id,time});
      return Response.json(messages[Number(id)]);
    }
  };
  const publishEvents = async ids => {
    notifications.push(...ids);
    for (const id of ids) ledger.outbox[id].attempts = 1;
  };
  const run = (deliver = publishEvents) => syncMailbox(store, deliver, options);
  return { ledger, run, reads, notifications, pending, options,
    advance:seconds=>{ time+=1000*seconds; }, state:()=>state };
}

for (const count of [700,1500]) {
  test('resumes '+count+' Paytm emails past 250 with a rolling read budget', async () => {
    const f = fixture(count);
    let jobs = 0;
    do {
      if (f.pending.length) f.advance(f.pending.shift());
      assert.ok(++jobs < 100);
      await f.run();
    } while (f.pending.length);
    await f.run();
    assert.equal(f.reads.length,count);
    assert.equal(new Set(f.reads.map(r=>r.id)).size,count);
    for (let i=80;i<count;i++) assert.ok(f.reads[i].time-f.reads[i-80].time>=60000);
    assert.ok(Object.values(f.ledger.orders).every(o=>o.status==='succeeded'));
    assert.equal(Object.keys(f.ledger.outbox).length,count);
    assert.equal(f.notifications.length,count);
    assert.equal(new Set(f.notifications).size,count);
    assert.equal(f.state().cursor.since,'101');
    console.log({count,jobs,reads:f.reads.length,confirmed:f.notifications.length,
      simulatedSeconds:(f.reads.at(-1).time-f.reads[0].time)/1000});
  });
}

test('failed reads release the lease and replay without duplicate events', async () => {
  const f = fixture(16);
  const real = f.options.fetcher;
  f.options.fetcher = async url => String(url).includes('/messages/9?') ? new Response(null,{status:503}) : real(url);
  await assert.rejects(f.run(),/503/);
  assert.equal(f.notifications.length,8);
  assert.equal(f.state().owner,undefined);
  f.options.fetcher = real;
  await f.run();
  assert.equal(f.notifications.length,16);
  assert.equal(new Set(f.notifications).size,16);
});

test('a webhook queue outage replays the saved confirmation without rereading the receipt', async () => {
  const f = fixture(1);
  await assert.rejects(f.run(async () => { throw new Error('webhook queue unavailable'); }), /webhook queue unavailable/);
  const [eventId] = Object.keys(f.ledger.outbox);
  assert.ok(eventId);
  assert.equal(f.ledger.orders['order-0'].status, 'succeeded');
  assert.equal(f.state().cursor.since, undefined);
  await f.run();
  assert.deepEqual(f.notifications, [eventId]);
  assert.equal(f.reads.length, 1);
  assert.equal(f.state().cursor.since, '101');
});

test('expired history falls back to a full sync, then consumes paginated new history', async () => {
  const f = fixture(1);
  await f.run();
  const real = f.options.fetcher;
  let pages = 0;
  f.options.fetcher = async url => {
    const u = new URL(url);
    if (!u.pathname.endsWith('/history')) return real(url);
    if (++pages===1) return new Response(null,{status:404});
    assert.equal(u.searchParams.get('startHistoryId'),'100');
    if (pages===2) return Response.json({historyId:'110',nextPageToken:'more',
      history:[{messagesAdded:[{message:{id:'0'}}]}]});
    assert.equal(u.searchParams.get('pageToken'),'more');
    return Response.json({historyId:'111'});
  };
  await f.run();
  assert.equal(pages,3);
  assert.equal(f.notifications.length,1);
  assert.equal(f.state().cursor.since,'111');
});

test('two workers share a Firebase lease and resume after a restart', {
  skip:process.env.TEST_LOCAL_RTDB!=='1'
},async t=>{
  const local = globalThis.fetch;
  const ns = 'demo-mail-'+Date.now();
  Object.assign(process.env,{
    FIREBASE_DATABASE_URL:'https://test-only.firebaseio.com', FIREBASE_CLIENT_EMAIL:'test@example.test',
    FIREBASE_PRIVATE_KEY:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'})
  });
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if (String(url)==='https://oauth2.googleapis.com/token') return Response.json({access_token:'mock'});
    assert.equal(url.origin,'https://test-only.firebaseio.com');
    assert.ok(url.pathname.startsWith('/upigateway/gmailSync/'));
    const {Authorization,...headers}=init.headers;
    return local('http://127.0.0.1:9009'+url.pathname+'?ns='+ns,{...init,headers});
  });
  const f=fixture(125);
  f.options.write=transaction;
  await Promise.all([f.run(),f.run()]);
  assert.equal(f.notifications.length,80);
  f.advance(61);
  await f.run();
  assert.equal(f.notifications.length,125);
  assert.equal(f.reads.length,125);
});

test('history receives new and duplicate label events without repeating confirmation', async () => {
  const f = fixture(2);
  const real = f.options.fetcher;
  f.options.fetcher = async url => {
    const target = new URL(url);
    if (target.pathname.endsWith('/messages')) return Response.json({messages:[{id:'0'}]});
    if (target.pathname.endsWith('/history')) {
      assert.equal(target.searchParams.get('labelId'),'receipts');
      return Response.json({historyId:'102',history:[{
        messagesAdded:[{message:{id:'0'}}],labelsAdded:[{message:{id:'1'},labelIds:['receipts']}]
      }]});
    }
    return real(url);
  };
  await f.run();
  await f.run();
  assert.equal(f.state().cursor.since,'102');
  assert.equal(f.notifications.length,2);
  assert.equal(f.reads.length,2);
});

test('a throttled read retains the cursor, schedules recovery and releases the mailbox', async () => {
  const f=fixture(2);
  const real=f.options.fetcher;
  f.options.fetcher=async url=>String(url).includes('/messages/1?')?new Response(null,{status:429}):real(url);
  await f.run();
  assert.deepEqual(f.pending,[65]);
  assert.equal(f.state().cursor.watermark,'100');
  assert.equal(f.state().owner,undefined);
  f.options.fetcher=real;
  f.advance(65);
  await f.run();
  assert.equal(f.notifications.length,2);
});
