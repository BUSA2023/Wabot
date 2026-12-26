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

async function dashboard(t, request, options = {}) {
  const token = randomBytes(32).toString('hex');
  const f = fixture(request, {token,...options});
  const server = healthServer(f.pairing).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (path, auth = token) => fetch(base + '/pair/' + path, {
    method: path === 'status' ? 'GET' : 'POST',
    headers: {Authorization:'Bearer ' + auth}
  });
  const read = async (path = 'status') => (await call(path)).json();
  return {...f, base, call, read, token};
}

test('public landing page and /ping never reveal QR, login or token or start a connection',async t=>{
  assert.throws(()=>createPairing({token:'short'}),/PAIRING_TOKEN/);
  const f = await dashboard(t,async()=> 'TESTCODE');
  let starts = 0;
  f.pairing.configure(() => starts++, 'postgres');
  for (const action of ['start','status','code']) {
    assert.equal((await f.call(action,'incorrect')).status,401);
    assert.equal((await fetch(f.base+'/pair/'+action, {method:action==='status'?'GET':'POST'})).status,401);
  }
  assert.equal((await fetch(f.base+'/pair?token=anything')).status,404);
  assert.equal((await fetch(f.base+'/pair/start')).status,404);
  assert.equal((await f.read()).stage,'idle');
  assert.equal(starts,0);
  await Promise.all([f.read('start'), f.read('start')]);
  assert.equal(starts,1);
  await f.update({qr:'private-qr'});
  assert.equal((await f.read()).code,undefined);
  await f.read('code');
  const data = await f.read();
  assert.match(data.image,/^data:image\/png;base64,/);
  assert.equal(data.code,'TESTCODE');
  assert.equal(data.backend,'postgres');
  for (const path of ['/','/pair','/link.js','/ping']) {
    const result = await fetch(f.base + path);
    assert.equal(result.status,200);
    assert.match(result.headers.get('cache-control'),/no-store/);
    const body = await result.text();
    assert.doesNotMatch(body,/TESTCODE|private-qr|data:image\/png/);
    assert.ok(!body.includes(f.token));
    if (path === '/') {
      assert.match(body,/Private QR login/);
      assert.match(result.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    }
  }
  assert.doesNotMatch(f.logs.join(),/TESTCODE|private-qr/);
});

test('QR rotates without phone-code requests, survives phone throttling and expires on disconnect',async t=>{
  let calls = 0, time = 10000, starts = 0;
  const f = await dashboard(t,async()=>{calls++;throw {data:429};},{now:()=>time});
  f.pairing.configure(()=>starts++, 'postgres');
  await f.read('start');
  await f.update({qr:'first'});
  const first = await f.read();
  await f.update({qr:'second'});
  const next = await f.read();
  assert.notEqual(first.image,next.image);
  assert.equal(calls,0);
  await f.read('code');
  assert.equal((await f.read()).limited,true);
  assert.equal((await f.read('code')).image,next.image);
  assert.equal(calls,1);
  await f.update({connection:'close'});
  assert.equal(f.pairing.reconnect({attempt:1,statusCode:408}),false);
  f.pairing.stop(true);
  assert.equal((await f.read()).image,undefined);
  assert.equal((await f.read('start')).stage,'expired');
  assert.equal(starts,1);
  time += 16000;
  assert.equal((await f.read('start')).stage,'connecting');
  assert.equal(starts,2);
});

test('successful pairing hides all codes and reports encrypted storage only after save',async t=>{
  const f = await dashboard(t,async()=> 'TESTCODE');
  let starts = 0;
  f.pairing.configure(()=>starts++,'postgres');
  await f.update({qr:'private-qr'});
  await f.read('code');
  f.auth.state.creds.account = {};
  await f.update({isNewLogin:true});
  const state = await f.read();
  assert.equal(state.image,undefined);
  assert.equal(state.code,undefined);
  assert.equal(f.pairing.reconnect({statusCode:515}),0);
  const {promise,resolve} = Promise.withResolvers();
  f.auth.saveCreds = () => promise;
  const pending = f.update({connection:'open'});
  assert.equal((await f.read()).saved,false);
  resolve();
  await pending;
  assert.equal((await f.read('start')).stage,'connected');
  assert.equal((await f.read()).saved,true);
  assert.equal(starts,0);
  await f.update({connection:'close'});
  assert.ok(f.pairing.reconnect({attempt:1,statusCode:408,isLoggedIn:true,initiatedBy:'transport'})>0);
  assert.equal((await f.read()).stage,'linking');
  assert.equal(f.pairing.reconnect({attempt:1,statusCode:401,isLoggedIn:true,initiatedBy:'server'}),false);
  assert.equal((await f.read('start')).stage,'stopped');
  assert.equal(starts,0);
});

test('a failed save never reports a durable login',async t=>{
  const f = await dashboard(t,async()=>assert.fail('Unexpected phone request'));
  f.auth.saveCreds = async () => { throw Error('storage offline'); };
  await f.update({connection:'open'});
  assert.equal((await f.read()).saved,false);
  assert.match(f.logs.join(),/could not be saved/);
});
