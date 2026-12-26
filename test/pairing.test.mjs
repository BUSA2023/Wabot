import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { bindBot, healthServer } from '../bot.mjs';
import { createPairing, diagnose } from '../pairing.mjs';

const number = '15550100002';
function fixture(request, options = {}) {
  const logs = [];
  const log = line => logs.push(line);
  const pairing = createPairing({ log, ...options });
  const sock = { ev:new EventEmitter(), requestPairingCode: request };
  const auth = { state:{creds:{}}, saveCreds:async () => {} };
  let rejected = 0;
  bindBot(sock, auth, number, async () => {}, log, pairing, () => rejected++);
  const [update] = sock.ev.listeners('connection.update');
  return { pairing, update, sock, auth, logs, rejected:()=>rejected };
}

test('transient errors use 30 and 60 second delays, capped at three requests', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let calls = 0;
  const f = fixture(async () => { calls++; throw {data:503, message:'secret'}; });
  await f.update({qr:'a'});
  await f.update({qr:'b'});
  t.mock.timers.tick(29999);
  assert.equal(calls,1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls,2);
  t.mock.timers.tick(60000);
  await flush();
  await f.update({qr:'c'});
  t.mock.timers.tick(999999);
  assert.equal(calls,3);
  assert.match(f.logs.join(),/503/);
  assert.doesNotMatch(f.logs.join(),/secret/);
});

test('rate limits stop retries and private error fields stay out of logs', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const err of [{data:429,output:{statusCode:500}}, {message:'rate-overlimit secret'}]) {
    let calls = 0;
    const f = fixture(async () => { calls++; throw err; });
    await f.update({qr:'first'});
    t.mock.timers.tick(200000);
    await f.update({qr:'second'});
    assert.equal(calls,1);
    assert.match(f.logs.join(),/Rate limited/);
    assert.doesNotMatch(f.logs.join(),/secret/);
    assert.equal(f.pairing.reconnect({attempt:1,statusCode:408}),false);
  }
  assert.equal(diagnose({data:400,output:{statusCode:500}}).retry,false);
  assert.doesNotMatch(diagnose({data:123456789, message:'secret'}).message,/secret|123456789/);
});

test('repeated QR events share one request and expired windows get fresh codes', async () => {
  let calls = 0, now = 0;
  const f = fixture(async () => 'TEST000' + (++calls),{now:()=>now});
  await Promise.all([f.update({qr:'first'}), f.update({qr:'second'})]);
  now = 60000;
  await f.update({qr:'third'});
  assert.equal(calls,1);
  now = 120000;
  await f.update({qr:'fourth'});
  assert.equal(calls,2);
  await f.update({connection:'close'});
  assert.equal(f.pairing.reconnect({attempt:1,statusCode:408}),60000);
  assert.equal(f.pairing.reconnect({attempt:3,statusCode:408}),false);
  assert.equal(f.pairing.reconnect({attempt:1,statusCode:401}),false);
  await f.update({qr:'next-window'});
  assert.equal(calls,3);
  assert.match(f.logs.join(),/TEST0003/);
});

test('late results and scheduled retries cannot revive a closed window',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {promise,resolve} = Promise.withResolvers();
  let calls = 0;
  const f = fixture(async () => { if (++calls===1) return promise; throw {data:503}; });
  const pending = f.update({qr:'a'});
  await f.update({connection:'close'});
  resolve('STALE123');
  await pending;
  assert.doesNotMatch(f.logs.join(),/STALE/);
  await f.update({qr:'b'});
  await f.update({isNewLogin:true});
  t.mock.timers.tick(30000);
  assert.equal(calls,2);
});

test('QR scan by another account stops before saving it',async()=>{
  const f = fixture(async()=> 'TESTCODE');
  f.auth.saveCreds = async()=>assert.fail('wrong account saved');
  f.auth.state.creds.me = {id:'15550100003:7@s.whatsapp.net'};
  f.sock.ev.emit('creds.update',{});
  await f.update({connection:'open'});
  assert.equal(f.rejected(),1);
  assert.doesNotMatch(f.logs.join(),/155501/);
});

test('pairing page requires a distinct password and goes away on successful linking',async t=>{
  assert.throws(()=>createPairing({token:'short'}),/PAIRING_TOKEN/);
  const token = randomBytes(32).toString('hex');
  const f = fixture(async()=> 'TESTCODE',{token});
  const server = healthServer(f.pairing).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const options = {headers:{Authorization:'Basic '+Buffer.from('bot:'+token).toString('base64')}};
  await f.update({qr:'private-qr'});
  assert.equal((await fetch(base+'/pair')).status,401);
  assert.equal((await fetch(base+'/pair',{headers:{Authorization:'Basic wrong'}})).status,401);
  assert.equal((await fetch(base+'/pair?token=anything')).status,404);
  const result = await fetch(base+'/pair',options);
  assert.equal(result.status,200);
  assert.match(result.headers.get('cache-control'),/no-store/);
  const html = await result.text();
  assert.match(html,/data:image\/png;base64,/);
  assert.match(html,/TESTCODE/);
  assert.doesNotMatch(html,/private-qr/);
  assert.doesNotMatch(f.logs.join(),/TESTCODE|private-qr/);
  assert.doesNotMatch(await (await fetch(base+'/ping')).text(),/TESTCODE|private-qr/);
  await f.update({connection:'open'});
  assert.equal((await fetch(base+'/pair',options)).status,404);
});

test('QR stays available on code rejection, then clears on disconnect',async t=>{
  const token = randomBytes(32).toString('hex');
  const f = fixture(async()=>{ throw {data:400}; },{token});
  const server = healthServer(f.pairing).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/pair';
  const read = async()=> (await fetch(url,{headers:{Authorization:'Basic '+Buffer.from('bot:'+token).toString('base64')}})).text();
  await f.update({qr:'private-qr'});
  assert.match(await read(),/data:image\/png/);
  await f.update({connection:'close'});
  assert.doesNotMatch(await read(),/data:image\/png/);
  assert.match(f.logs.join(),/400/);
});
