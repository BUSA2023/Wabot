// v2.3. The cloud store holds only encrypted Baileys auth data. No export route.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BufferJSON, migrateAuthState, useSqliteAuthState } from 'baileys';
import pg from 'pg';

const local = dbPath => useSqliteAuthState({ dbPath, driver: 'node:sqlite' });
const stringify = value => JSON.stringify(value, BufferJSON.replacer);
const parse = text => JSON.parse(text, BufferJSON.reviver);
const dbProblem = 'Could not open the session database. Check DATABASE_URL, TLS, permissions and database availability.';
const keyProblem = 'Cannot read the saved login. Verify the original SESSION_DATA, SESSION_NAME and BOT_NUMBER. No session was replaced.';
class SessionError extends Error {}

function checkAccount(creds, number) {
  const current = creds.me?.id?.split(/[:@]/)[0];
  if (current && current !== number) throw new SessionError('The stored login belongs to a different BOT_NUMBER.');
}

export function databaseOptions(raw) {
  // Whitelist fields so URL switches cannot override TLS or load key files.
  try {
    const url = new URL(raw);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
        !url.username || !url.password || !/^\/[^/]+$/.test(url.pathname) || url.hash) throw Error();
    return {
      host: url.hostname, port: Number(url.port || 5432),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)),
      ssl: { rejectUnauthorized: true }, enableChannelBinding: true,
      connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000,
      query_timeout: 25000, max: 1
    };
  } catch {
    throw new SessionError('DATABASE_URL must be a full PostgreSQL connection string with username, password and database.');
  }
}

function vault(secret, name, number) {
  if (!/^[a-f0-9]{64}$/i.test(secret)) {
    throw new SessionError('SESSION_DATA must be the 64-character private key from session-key.html. Keep the original key after setup.');
  }
  const context = JSON.stringify(['wa-radio-v1', name, number]);
  const derive = label => hkdfSync('sha256', Buffer.from(secret, 'hex'), context, label, 32);
  const dataKey = derive('encrypted-records');
  const indexKey = derive('record-ids');
  const aad = id => Buffer.from(JSON.stringify([context, id]));
  function slot(type, id) {
    return createHmac('sha256', indexKey).update(JSON.stringify([type, id])).digest('hex');
  }
  function seal(id, plaintext) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dataKey, nonce);
    cipher.setAAD(aad(id));
    const bytes = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), bytes]).toString('base64');
  }
  function open(id, encoded) {
    try {
      const bytes = Buffer.from(encoded, 'base64');
      const dec = createDecipheriv('aes-256-gcm', dataKey, bytes.subarray(0, 12));
      dec.setAAD(aad(id));
      dec.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([dec.update(bytes.subarray(28)), dec.final()]).toString('utf8');
    } catch { throw new SessionError(keyProblem); }
  }
  return {slot, seal, open};
}

const schema = `
  CREATE TABLE IF NOT EXISTS public.wa_radio_session_v1 (
    name text PRIMARY KEY, writer uuid NOT NULL, creds text NOT NULL
  );
  CREATE TABLE IF NOT EXISTS public.wa_radio_keys_v1 (
    name text NOT NULL REFERENCES public.wa_radio_session_v1(name) ON DELETE CASCADE,
    slot text NOT NULL, sealed text NOT NULL, PRIMARY KEY (name, slot)
  )`;

// One atomic statement per key batch. The writer token prevents a retiring
// Render process from overwriting records after the next process takes over.
const changeKeys = `
  WITH active AS (
    SELECT name FROM public.wa_radio_session_v1 WHERE name=$1 AND writer=$2 FOR UPDATE
  ), removed AS (
    DELETE FROM public.wa_radio_keys_v1 k USING active a
    WHERE k.name=a.name AND ($3::boolean OR k.slot=ANY($4::text[]))
  ), saved AS (
    INSERT INTO public.wa_radio_keys_v1 (name,slot,sealed)
    SELECT a.name,p.key,p.value FROM active a CROSS JOIN jsonb_each_text($5::jsonb) p
    ON CONFLICT (name,slot) DO UPDATE SET sealed=excluded.sealed
  )
  SELECT name FROM active`;

function pack(v, data) {
  const put = {}, remove = [];
  for (const [type, group] of Object.entries(data)) {
    for (const [id, value] of Object.entries(group || {})) {
      const slot = v.slot(type, id);
      if (value === null) remove.push(slot);
      else put[slot] = v.seal(slot, JSON.stringify([type, id, stringify(value)]));
    }
  }
  return [remove, JSON.stringify(put)];
}

async function initialize(pool, cache, v, opts) {
  const {name, writer, number, importPath} = opts;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // Also serializes the first CREATE TABLE on simultaneous cold starts.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('wa-radio-setup-v1'))");
    await db.query(schema);
    const {rows:[row]} = await db.query('SELECT creds FROM public.wa_radio_session_v1 WHERE name=$1 FOR UPDATE', [name]);
    if (row) {
      const creds = parse(v.open('creds', row.creds));
      checkAccount(creds, number);
      cache.state.creds = creds;
      const result = await db.query('SELECT slot,sealed FROM public.wa_radio_keys_v1 WHERE name=$1', [name]);
      const data = Object.create(null);
      for (const {slot, sealed} of result.rows) {
        const [type, id, raw] = JSON.parse(v.open(slot, sealed));
        if (slot !== v.slot(type, id)) throw new SessionError(keyProblem);
        (data[type] ??= Object.create(null))[id] = parse(raw);
      }
      await cache.state.keys.set(data);
      await db.query('UPDATE public.wa_radio_session_v1 SET writer=$2 WHERE name=$1', [name, writer]);
      await db.query('COMMIT');
      return creds.account ? 'restored' : 'pending';
    }

    const toInsert = {};
    if (importPath) {
      if (!existsSync(importPath)) throw new SessionError('No session.sqlite at DATA_DIR. Disable SESSION_IMPORT_LOCAL to pair a new device.');
      const previous = await local(importPath);
      try {
        checkAccount(previous.state.creds, number);
        if (!previous.state.creds.account) throw new SessionError('Local login is not paired. Disable SESSION_IMPORT_LOCAL to pair a new device.');
        // Use the pinned Baileys migration routine and verify the complete key set.
        const dest = { creds:cache.state.creds, keys:{...cache.state.keys, set:async data => {
          await cache.state.keys.set(data);
          Object.assign(toInsert, JSON.parse(pack(v, data)[1]));
        }}};
        const report = await migrateAuthState({from:previous.state, to:dest, skipExisting:false, verify:true});
        if (!report.verified || report.warnings.length) throw new SessionError('Local session migration could not be verified. Original retained.');
      } finally { previous.close(); }
    }
    await db.query('INSERT INTO public.wa_radio_session_v1(name,writer,creds) VALUES($1,$2,$3)',
      [name,writer,v.seal('creds', stringify(cache.state.creds))]);
    if (importPath) await db.query(changeKeys, [name, writer, false, [], JSON.stringify(toInsert)]);
    await db.query('COMMIT');
    return importPath ? 'migrated' : 'new';
  } catch (err) {
    await db.query('ROLLBACK').catch(()=>{});
    throw err;
  } finally { db.release(); }
}

export async function openSession({dir, number, env=process.env, onFailure=()=>{}}) {
  const dbPath = join(dir, 'session.sqlite');
  const secret = env.SESSION_DATA?.trim();
  const url = env.DATABASE_URL?.trim();
  const name = env.SESSION_NAME?.trim() || 'main';
  const importing = /^(on|1|true|yes)$/i.test(env.SESSION_IMPORT_LOCAL || '');
  if (!url && !secret && !importing) {
    const auth = await local(dbPath);
    try { checkAccount(auth.state.creds, number); }
    catch (err) { auth.close(); throw err; }
    return {...auth, backend:'sqlite', source:auth.state.creds.account ? 'restored' : 'new'};
  }
  if (!secret || !url) throw new SessionError('Set both DATABASE_URL and SESSION_DATA for persistent login. No temporary login was started.');
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(name)) throw new SessionError('Use letters, numbers, underscores or hyphens for SESSION_NAME.');
  const v = vault(secret, name, number);
  const pool = new pg.Pool(databaseOptions(url));
  // An idle connection may close when the DB suspends. pg discards it.
  pool.on('error', () => {});
  const writer = randomUUID();
  const cache = await local(':memory:');
  let source;
  try {
    source = await initialize(pool, cache, v, {name,writer,number,importPath: importing ? dbPath : null});
  } catch (err) {
    cache.close();
    await pool.end().catch(()=>{});
    throw err instanceof SessionError ? err : new SessionError(dbProblem);
  }

  let tail = Promise.resolve(), failed, closing = false;
  function enqueue(task) {
    if (closing) return Promise.reject(new SessionError('Session is closed.'));
    const op = tail.then(async () => {
      if (failed) throw failed;
      try { return await task(); }
      catch (err) {
        failed = err instanceof SessionError ? err : new SessionError('Database save failed. Stopping to protect the saved session.');
        queueMicrotask(() => onFailure(failed.message));
        throw failed;
      }
    });
    tail = op.catch(()=>{});
    return op;
  }
  async function write(sql, values) {
    for (let attempt=0; ; attempt++) {
      try {
        const r = await pool.query(sql, values);
        if (r.rowCount !== 1) throw new SessionError('Another deployment took over this session. Stopping the previous writer.');
        return;
      } catch (err) {
        if (err instanceof SessionError || attempt >= 2) throw err;
        // Only retry idempotent writes, in the same order as received.
        await sleep(400 * 3 ** attempt);
      }
    }
  }
  const keys = cache.state.keys;
  const creds = cache.state.creds;
  return {
    backend:'postgres', source,
    state: { creds, keys: {
      ...keys,
      async get(type, ids) {
        await tail;
        if (failed) throw failed;
        return keys.get(type, ids);
      },
      async set(data) {
        const snapshot = structuredClone(data);
        const [remove, put] = pack(v, snapshot);
        await enqueue(async () => {
          await write(changeKeys, [name,writer,false,remove,put]);
          await keys.set(snapshot);
        });
      },
      async clear() {
        await enqueue(async () => {
          await write(changeKeys, [name,writer,true,[],'{}']);
          await keys.clear();
        });
      }
    }},
    async saveCreds() {
      const sealed = v.seal('creds', stringify(creds));
      await enqueue(() => write('UPDATE public.wa_radio_session_v1 SET creds=$3 WHERE name=$1 AND writer=$2', [name,writer,sealed]));
    },
    async close() {
      if (closing) return;
      closing = true;
      await tail;
      cache.close();
      await pool.end();
    }
  };
}
