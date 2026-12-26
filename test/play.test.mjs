import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile, readdir, symlink, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once, EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { prepareWAMessageMedia, useSqliteAuthState, makeWASocket } from 'baileys';
import { createSongHandler } from '../play.mjs';
import { bindBot, healthServer } from '../bot.mjs';

const owner = '15550100001';
const pn = owner + '@s.whatsapp.net';
const group = '120111111111111@g.us';
const mp3 = await readFile(new URL('./silence.mp3', import.meta.url));
let serial = 0;

function incoming(text, key = {}, content) {
  return {
    key: { remoteJid: pn, id: String(++serial), fromMe: false, ...key },
    message: content ?? { conversation: text }
  };
}

function documentMsg(caption, key = {}, fileLength = mp3.length) {
  const documentMessage = { caption, fileLength, fileName: 'recording.mp3', mimetype: 'audio/mpeg' };
  return incoming('', key, { documentWithCaptionMessage: { message: { documentMessage } } });
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wa-play-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const songsDir = join(root, 'songs');
  const uploadDir = join(root, 'uploads');
  await mkdir(songsDir);
  const handle = createSongHandler({
    ownerNumber: owner, songsDir, uploadDir, online: false,
    download: async () => Readable.from([mp3]), ...options
  });
  const sent = [];
  const sock = {
    ev: new EventEmitter(),
    async sendMessage(jid, content, opts) { sent.push({ jid, content, opts }); }
  };
  return {
    songsDir, uploadDir, sock, handle, sent,
    run: m => handle(sock, m),
    save: (file, bytes = mp3) => writeFile(join(songsDir, file), bytes)
  };
}

test('a DM produces a playable Baileys audio message with the original byte count and duration', async t => {
  const f = await setup(t);
  await f.save('Morning_Sky.MP3');
  const message = incoming('  .PLAY   morning sky  ');
  assert.equal(await f.run(message), true);
  assert.equal(f.sent.length, 1);
  const { jid, content, opts } = f.sent[0];
  assert.equal(jid, pn);
  assert.equal(opts.quoted, message);
  assert.deepEqual(await readFile(content.audio.url), mp3);
  const media = await prepareWAMessageMedia(content, {
    jid,
    upload: async (path, meta) => {
      assert.equal(meta.mediaType, 'audio');
      assert.ok((await readFile(path)).length > 0);
      return { mediaUrl: 'https://offline.invalid/test', directPath: '/test' };
    }
  });
  assert.equal(media.audioMessage.mimetype, 'audio/mpeg');
  assert.equal(media.audioMessage.ptt, false);
  assert.equal(Number(media.audioMessage.fileLength), mp3.length);
  assert.equal(media.audioMessage.seconds, 2);
  assert.equal(media.documentMessage, null);
});

test('a Malayalam group request is quoted and returned only to that group', async t => {
  const f = await setup(t);
  await f.save('മഴ പാട്ട്.mp3');
  const msg = incoming('', { remoteJid: group, participant: '125:1@lid', participantAlt: pn },
    { ephemeralMessage: { message: { extendedTextMessage: { text: '.play മഴ' } } } });
  await f.run(msg);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].jid, group);
  assert.equal(f.sent[0].opts.quoted, msg);
  assert.equal(f.sent[0].content.audio.url, join(f.songsDir, 'മഴ പാട്ട്.mp3'));
});

test('owner lookup uses alternate or mapped numbers without redirecting an incoming LID', async t => {
  const f = await setup(t);
  await f.save('Rain.mp3');
  const lid = '999@lid';
  await f.run(incoming('.play rain', { remoteJid: lid, remoteJidAlt: pn }));
  f.sock.signalRepository = { lidMapping: { getPNForLID: async () => pn } };
  await f.run(incoming('.play rain', { remoteJid: lid }));
  assert.deepEqual(f.sent.map(x => x.jid), [lid, lid]);
});

test('other users, unverified IDs, broadcasts, own replies and unrelated commands are ignored', async t => {
  const f = await setup(t);
  const stranger = '11111000000@s.whatsapp.net';
  for (const key of [{ remoteJid: stranger, remoteJidAlt: pn }, { remoteJid: group, participant: stranger, participantAlt: pn },
    { remoteJid: owner + '@lid' }, { remoteJid: 'status@broadcast' }, { fromMe: true }, {remoteJid: group}]) {
    assert.equal(await f.run(incoming('.play Rain', key)), false);
  }
  for (const cmd of ['.playlist', '!play', '!add song', 'ordinary chat']) {
    assert.equal(await f.run(incoming(cmd)), false);
  }
  assert.equal(f.sent.length, 0);
});

test('missing title, empty library, no match, collisions, exact match and repeat events', async t => {
  const f = await setup(t);
  await f.run(incoming('.play'));
  await f.run(incoming('.play rain'));
  await f.save('Rain One.mp3');
  await f.save('Rain Two.mp3');
  await f.run(incoming('.play snow'));
  await f.run(incoming('.play rain'));
  await f.run(incoming('.songs'));
  assert.match(f.sent[0].content.text, /title/);
  assert.match(f.sent[1].content.text, /\.save/);
  assert.match(f.sent[2].content.text, /No matching/);
  assert.match(f.sent[3].content.text, /Rain One[\s\S]*Rain Two/);
  assert.match(f.sent[4].content.text, /Saved MP3s/);
  await f.save('Rain.mp3');
  const msg = incoming('.play rain.mp3');
  await Promise.all([f.run(msg), f.run(msg)]);
  assert.equal(f.sent.length, 6);
  assert.equal(f.sent[5].content.audio.url, join(f.songsDir, 'Rain.mp3'));
});

test('DM document upload works immediately, survives handler recreation and cannot overwrite', async t => {
  const f = await setup(t);
  await f.run(documentMsg('.save Morning Sky'));
  await f.run(documentMsg('.save Morning Sky'));
  assert.match(f.sent[0].content.text, /Saved/);
  assert.match(f.sent[1].content.text, /taken/);
  const handle = createSongHandler({ ownerNumber: owner, online: false, songsDir: f.songsDir, uploadDir: f.uploadDir });
  await handle(f.sock, incoming('.play sky', { remoteJid: group, participant: pn }));
  assert.equal(f.sent[2].jid, group);
  assert.deepEqual(await readFile(f.sent[2].content.audio.url), mp3);
  assert.deepEqual(await readdir(f.uploadDir), ['Morning Sky.mp3']);
});

test('reply-based save requires the actual recent owner upload in that chat', async t => {
  const f = await setup(t);
  const audio = incoming('', {}, { audioMessage: { mimetype: 'audio/mpeg', ptt: false } });
  const save = stanzaId => incoming('', {}, { extendedTextMessage: { text: '.save Test', contextInfo: { stanzaId } } });
  await f.run(save('invented'));
  assert.match(f.sent[0].content.text, /attach/);
  await f.run(audio);
  await f.run(save(audio.key.id));
  assert.match(f.sent[1].content.text, /Saved/);
  await f.run(incoming('.play Test'));
  assert.equal(f.sent[2].content.mimetype, 'audio/mpeg');
});

test('group uploads, oversized files, paths, URLs, bad formats and symlinks never play', async t => {
  let fetched = 0;
  const f = await setup(t, { download: async () => { fetched++; return Readable.from([Buffer.from('oops')]); } });
  await f.run(documentMsg('.save Test', { remoteJid: group, participant: pn }));
  await f.run(documentMsg('.save Test', {remoteJid: '11111000000@s.whatsapp.net'}));
  await f.run(documentMsg('.save ../bad'));
  await f.run(documentMsg('.save Large', {}, 17 * 1024 * 1024));
  await f.run(incoming('.play https://example.com/song.mp3'));
  await f.run(incoming('.play ../secret'));
  assert.equal(fetched, 0);
  await f.run(documentMsg('.save Fake', {}, 4));
  assert.deepEqual(await readdir(f.uploadDir), []);
  assert.equal(fetched, 1);
  await f.save('Broken.mp3', 'wrong format');
  await f.save('Big.mp3');
  await truncate(join(f.songsDir, 'Big.mp3'), 17 * 1024 * 1024);
  await symlink(join(f.songsDir, 'Big.mp3'), join(f.songsDir, 'Link.mp3'));
  for (const cmd of ['.play broken', '.play big', '.play link']) await f.run(incoming(cmd));
  assert.ok(f.sent.every(m => m.content.text));
  assert.match(f.sent.at(-2).content.text, /16 MiB/);
  assert.match(f.sent.at(-1).content.text, /No matching/);
});

test('notify batches stay ordered, history is ignored and only one pairing code is requested', async t => {
  const f = await setup(t);
  let requested = 0;
  f.sock.requestPairingCode = async () => { requested++; return 'FAKECODE'; };
  const auth = { state: { creds: {} }, saveCreds: async () => {} };
  bindBot(f.sock, auth, '15550100002', f.handle, () => {});
  const [update] = f.sock.ev.listeners('connection.update');
  await update({qr: 'first'});
  await update({qr: 'second'});
  assert.equal(requested, 1);
  const [receive] = f.sock.ev.listeners('messages.upsert');
  await receive({ type: 'append', messages: [incoming('.play')] });
  await receive({ type: 'notify', requestId: 'history', messages: [incoming('.play')] });
  assert.equal(f.sent.length, 0);
  await receive({ type: 'notify', messages: [documentMsg('.save Tune'), incoming('.play Tune')] });
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].content.mimetype, 'audio/mpeg');
});

test('SQLite session adapter and the Baileys socket initialize without a network connection', async () => {
  const auth = await useSqliteAuthState({ dbPath: ':memory:', driver: 'node:sqlite' });
  const sock = makeWASocket({ auth: auth.state, autoConnect: false });
  assert.equal(sock.status, 'idle');
  await auth.saveCreds();
  await sock.destroy();
  auth.close();
});

test('the health endpoint exposes no songs, keys or pairing data', async t => {
  const server = healthServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const ping = await fetch(base + '/ping');
  assert.equal(ping.status, 200);
  assert.equal((await ping.text()).trim(), 'WA RadioBot process running');
  for (const path of ['/backup', '/session.sqlite', '/.env', '/songs/test.mp3', '/play']) {
    assert.equal((await fetch(base + path)).status, 404);
  }
});
