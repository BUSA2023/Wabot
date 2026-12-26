import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { makeWASocket, useSqliteAuthState } from 'baileys';
import pg from 'pg';
import { openSession, databaseOptions } from '../session.mjs';
import { bindBot } from '../bot.mjs';

const number='15550100002';
const secret=()=>randomBytes(32).toString('hex');
const url=process.env.TEST_DATABASE_URL;
const dbTest=(name,fn)=>test(name,{skip:!url && 'Requires an isolated TEST_DATABASE_URL with TLS'},fn);
async function folder(t) {
  const dir=await mkdtemp(join(tmpdir(),'radio-session-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  return dir;
}
function paired(auth) {
  Object.assign(auth.state.creds,{me:{id:number+':8@s.whatsapp.net',name:'offline-fixture'},account:{details:Buffer.from('paired-test')},registered:true});
}
async function fixture(t) {
  const dir=await folder(t);
  const name='test_'+randomUUID();
  const env={DATABASE_URL:url,SESSION_DATA:secret(),SESSION_NAME:name};
  const handles=new Set(), pool=new pg.Pool(databaseOptions(url));
  const open=async (opts={})=>{
    const auth=await openSession({dir,number,env,...opts});
    handles.add(auth);
    return auth;
  };
  t.after(async()=>{
    for(const auth of handles) await auth.close();
    try { await pool.query('DELETE FROM public.wa_radio_session_v1 WHERE name=$1',[name]); }
    finally { await pool.end(); }
  });
  return {dir,name,env,open,pool};
}

test('previous SQLite session reopens without credentials leaving the machine',async t=>{
  const opts={dir:await folder(t),number,env:{}};
  const first=await openSession(opts);
  paired(first);
  await first.saveCreds();
  await first.state.keys.set({session:{test:Buffer.from('abc')}});
  await first.close();
  const next=await openSession(opts);
  assert.equal(next.source,'restored');
  assert.equal(next.backend,'sqlite');
  assert.deepEqual((await next.state.keys.get('session',['test'])).test,Buffer.from('abc'));
  await next.close();
  await assert.rejects(openSession({...opts,number:'15550109999'}),/different BOT_NUMBER/);
});

test('incomplete cloud settings stop before pairing or creating a temporary session',async t=>{
  const dir=await folder(t);
  for(const env of [{SESSION_DATA:secret()},{DATABASE_URL:'postgres://invalid'},{SESSION_IMPORT_LOCAL:'on'},
    {DATABASE_URL:'postgres://example.test',SESSION_DATA:'too-short'},
    {DATABASE_URL:'bad-secret-connection',SESSION_DATA:secret()}]) {
    await assert.rejects(openSession({dir,number,env}),e=>/SESSION_DATA|DATABASE_URL/.test(e.message) && !e.message.includes('bad-secret-connection'));
  }
  assert.deepEqual(await readdir(dir),[]);
});
test('database TLS cannot be disabled by a URL flag and URL credentials are decoded',()=>{
  const opts=databaseOptions('postgresql://user:example%2Fpass@db.example.test/wa?sslmode=disable&sslkey=unused&host=unused');
  assert.equal(opts.host,'db.example.test');
  assert.equal(opts.password,'example/pass');
  assert.deepEqual(opts.ssl,{rejectUnauthorized:true});
});
test('a paired device never requests a new pairing code and saves credential changes',async()=>{
  const sock={ev:new EventEmitter(),requestPairingCode:async()=>assert.fail('Unexpected new pairing')};
  const logs=[];let n=0;
  const auth={backend:'postgres',state:{creds:{}},saveCreds:async()=>{n++}};
  paired(auth);
  bindBot(sock,auth,number,async()=>{},msg=>logs.push(msg));
  sock.ev.emit('creds.update',{});
  await sock.ev.listeners('connection.update')[0]({qr:'unused',connection:'open'});
  assert.equal(n,2);
  assert.match(logs[0],/Login saved/);
  assert.ok(!logs.join(' ').includes(number));
});

dbTest('encrypted credentials and key changes survive a fresh process directory, then reopen in Baileys',async t=>{
  const f=await fixture(t);
  const auth=await f.open();
  assert.equal(auth.source,'new');
  paired(auth);
  const identity=Buffer.from(auth.state.creds.signedIdentityKey.private);
  const writes=[];
  for(let i=0;i<5;i++) {
    auth.state.creds.nextPreKeyId=i+23;
    writes.push(auth.saveCreds());
  }
  writes.push(auth.state.keys.set({session:{a:Buffer.from('first'),b:Buffer.from('second')},
    'app-state-sync-key':{c:{keyData:Buffer.from('test-sync')}},
    'lid-mapping':{private_id:'a-private-mapping'}}));
  writes.push(auth.state.keys.set({session:{a:Buffer.from('updated'),b:null}}));
  await auth.close();
  await Promise.all(writes);
  const raw=await f.pool.query('SELECT creds,slot,sealed FROM public.wa_radio_session_v1 JOIN public.wa_radio_keys_v1 USING(name) WHERE name=$1',[f.name]);
  assert.equal(raw.rowCount,3);
  for(const value of [number,'offline-fixture','a-private-mapping','private_id','test-sync',f.env.SESSION_DATA]) {
    assert.ok(!JSON.stringify(raw.rows).includes(value));
  }
  const next=await f.open({dir:await folder(t)});
  assert.equal(next.source,'restored');
  assert.equal(next.state.creds.nextPreKeyId,27);
  assert.deepEqual(next.state.creds.signedIdentityKey.private,identity);
  assert.deepEqual(await next.state.keys.get('session',['a','b']),{a:Buffer.from('updated')});
  assert.deepEqual((await next.state.keys.get('app-state-sync-key',['c'])).c.keyData,Buffer.from('test-sync'));
  assert.deepEqual(await next.state.keys.get('lid-mapping',['private_id']),{private_id:'a-private-mapping'});
  const sock=makeWASocket({auth:next.state,autoConnect:false});
  assert.equal(sock.status,'idle');
  await sock.destroy();
  await next.state.keys.clear();
  await next.close();
  const after=await f.open();
  assert.deepEqual(await after.state.keys.get('session',['a']),{});
  assert.equal(after.source,'restored');
});
dbTest('a failed unlock or different bot number never replaces a valid login',async t=>{
  const f=await fixture(t);
  const a=await f.open();
  paired(a);
  await a.saveCreds();
  await assert.rejects(f.open({env:{...f.env,SESSION_DATA:secret()}}),/original SESSION_DATA/);
  await assert.rejects(f.open({number:'15550666666'}),/original SESSION_DATA/);
  a.state.creds.nextPreKeyId=57;
  await a.saveCreds();
  const b=await f.open();
  assert.equal(b.state.creds.nextPreKeyId,57);
});
dbTest('new deployment prevents all stale writes from a retiring instance',async t=>{
  const f=await fixture(t);
  const failures=[];
  const a=await f.open({onFailure:msg=>failures.push(msg)});
  paired(a);
  await a.saveCreds();
  const b=await f.open();
  await b.state.keys.set({session:{a:Buffer.from('current')}});
  await assert.rejects(a.state.keys.set({session:{a:Buffer.from('old')}}),/Another deployment/);
  await assert.rejects(a.saveCreds(),/Another deployment/);
  assert.equal(failures.length,1);
  const c=await f.open();
  assert.deepEqual(await c.state.keys.get('session',['a']),{a:Buffer.from('current')});
});
dbTest('explicit migration retains the original SQLite file and does not reimport over newer cloud data',async t=>{
  const f=await fixture(t);
  const env={...f.env,SESSION_IMPORT_LOCAL:'on'};
  const first=await useSqliteAuthState({dbPath:join(f.dir,'session.sqlite'),driver:'node:sqlite'});
  paired(first);
  first.state.creds.nextPreKeyId=40;
  await first.state.keys.set({session:{id1:Buffer.from('persist')},'sender-key':{test:Buffer.from('sender')}});
  await first.saveCreds();
  first.close();
  const a=await f.open({env});
  assert.equal(a.source,'migrated');
  assert.equal(a.state.creds.nextPreKeyId,40);
  a.state.creds.nextPreKeyId=41;
  await a.saveCreds();
  await a.close();
  const old=await openSession({dir:f.dir,number,env:{}});
  assert.equal(old.state.creds.nextPreKeyId,40);
  await old.close();
  await rm(f.dir,{recursive:true,force:true});
  const b=await f.open({env});
  assert.equal(b.source,'restored');
  assert.equal(b.state.creds.nextPreKeyId,41);
  assert.deepEqual(await b.state.keys.get('session',['id1']),{id1:Buffer.from('persist')});
  assert.deepEqual(await b.state.keys.get('sender-key',['test']),{test:Buffer.from('sender')});
});
