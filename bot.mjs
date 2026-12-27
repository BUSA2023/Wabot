import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Browsers, DEFAULT_CONNECTION_CONFIG, DisconnectReason, makeWASocket
} from 'baileys';
import { createSongHandler, phone } from './play.mjs';

import { createPairing, diagnose } from './pairing.mjs';
import { openSession } from './session.mjs';

export function healthServer(pairing) {
  return createServer(async (req, res) => {
    try {
      if (pairing && await pairing.serve(req, res)) return;
    } catch {
      res.writeHead(503, { 'Cache-Control': 'no-store' });
      res.end('Pairing unavailable.');
      return;
    }
    const ok = ['GET', 'HEAD'].includes(req.method) && ['/', '/ping'].includes(req.url);
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(ok ? 'WA RadioBot process running\n' : 'Not found\n');
  });
}

// Separate startup from connection so the adapter can be verified completely offline.
export function bindBot(sock, auth, botNumber, handleSong, log = console.log,
    pairing = createPairing({ log }), onMismatch = () => sock.destroy()) {
  let rejected = false;
  function wrongAccount() {
    const id = auth.state.creds.me?.id?.split(/[:@]/)[0];
    if (!rejected && id && id !== botNumber) {
      rejected = true;
      pairing.finish();
      log('Wrong WhatsApp account. Unlink this device and scan with BOT_NUMBER.');
      void onMismatch();
    }
    return rejected;
  }
  let pending = Promise.resolve();
  sock.ev.on('creds.update', () => {
    if (wrongAccount()) return;
    if (auth.state.creds.account) pairing.finish();
    return auth.saveCreds().catch(() => {
      log('Session save failed. Check the configured session store.');
    });
  });
  sock.ev.on('connection.update', async event => {
    if (wrongAccount()) return;
    const { connection, lastDisconnect, passkeyRequired } = event;
    const action = pairing.update(event, sock, auth, botNumber);
    if (passkeyRequired) log('WhatsApp requested a passkey. This pairing cannot complete automatically.');
    if (connection === 'open') {
      try {
        await auth.saveCreds();
        pairing.recordSave(true);
        log(auth.backend === 'postgres' ? 'WhatsApp connected. Login saved in encrypted PostgreSQL storage.' :
          'WhatsApp connected. Login saved in local SQLite storage.');
      } catch {
        pairing.recordSave(false);
        log('WhatsApp connected, but the login could not be saved.');
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) log(auth.backend === 'postgres' ?
        'WhatsApp logged out. To pair again use a new SESSION_NAME with SESSION_IMPORT_LOCAL=off.' :
        'Logged out. Stop the process, move the old session aside and pair again.');
      else if (code === DisconnectReason.connectionReplaced) log('Another connection replaced this one. Use one running instance.');
      else if (code !== DisconnectReason.restartRequired) log('WhatsApp disconnected. Status ' + (code ?? 'unknown'));
    }
    return action;
  });
  sock.ev.on('messages.upsert', event => {
    if (rejected || event.type !== 'notify' || event.requestId != null) return;
    for (const msg of event.messages) {
      // Preserve the order of an upload followed by a save or play request.
      pending = pending.then(() => handleSong(sock, msg)).catch(() => {
        log('A message could not be processed. Check the connection and folder permissions.');
      });
    }
    return pending;
  });
}

async function main() {
  process.umask(0o077);
  const ownerNumber = phone(process.env.OWNER_NUMBER);
  const botNumber = phone(process.env.BOT_NUMBER, 'BOT_NUMBER');
  if (botNumber === ownerNumber) throw new Error('The bot and owner must use two different WhatsApp numbers.');
  const pairing = createPairing({ token: process.env.PAIRING_TOKEN });
  const dir = resolve(process.env.DATA_DIR || './data');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let stopping = false;
  const auth = await openSession({dir, number: botNumber, onFailure: reason => {
    if (stopping) return;
    console.error(reason);
    process.exitCode = 1;
    void stop().catch(() => { console.error('Shutdown failed.'); });
  }});
  if (auth.backend === 'postgres') {
    console.log({
      new:'New database session. Pair the bot phone once.',
      migrated:'Previous SQLite login imported into PostgreSQL.',
      restored:'Saved PostgreSQL session restored. Connecting to WhatsApp.',
      pending:'Pairing is incomplete. Waiting for the bot phone.'
    }[auth.source]);
  } else {
    console.log('Using local SQLite. On Render use a persistent disk or set DATABASE_URL and SESSION_DATA to retain login.');
  }
  if (auth.state.creds.account) pairing.finish();
  else if (process.env.PAIRING_TOKEN) console.log('Private WhatsApp pairing ready at / over HTTPS.');
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({}, { level: 'silent' });
  const sock = makeWASocket({
    auth: auth.state,
    autoConnect: false,
    reconnect: pairing.reconnect,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    enableRecentMessageCache: true,
    logger
  });
  bindBot(sock, auth, botNumber, createSongHandler({ ownerNumber, playAsFile: true }), console.log, pairing, stop);
  pairing.configure(connect, auth.backend);
  const server = healthServer(pairing);
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.PORT ? '0.0.0.0' : '127.0.0.1', () => console.log('Health check on port ' + port + ' at /ping'));
  async function stop() {
    if (stopping) return;
    stopping = true;
    pairing.finish();
    server.close();
    try { await sock.destroy(); }
    finally { await auth.close(); }
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  async function connect() {
    try {
      const creds = auth.state.creds;
      // A previous, unfinished phone-code request can leave a placeholder ID.
      // Baileys needs it absent to accept QR secret refreshes on a fresh attempt.
      if (process.env.PAIRING_TOKEN && creds.pairingCode && !creds.account && !creds.signalIdentities?.length) {
        delete creds.me;
        delete creds.pairingCode;
      }
      await sock.connect();
    } catch (err) {
      if (stopping) return;
      const issue = diagnose(err);
      console.error('Connection stopped. ' + issue.message);
      if (!auth.state.creds.account) {
        pairing.stop(issue.retry);
        return;
      }
      // Do not restart-loop after logout, a revoked link or an account conflict.
      pairing.stop();
      console.error('Saved login disconnected. Check the WhatsApp status above.');
    }
  }
  // A saved login always reconnects on boot, even when nobody opens the page.
  if (auth.state.creds.account || !process.env.PAIRING_TOKEN) await connect();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('Startup failed:', error.message);
    process.exitCode = 1;
  });
}
