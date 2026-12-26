import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Browsers, DEFAULT_CONNECTION_CONFIG, DisconnectReason, makeWASocket
} from 'baileys';
import { createSongHandler, phone } from './play.mjs';

import { openSession } from './session.mjs';

export function healthServer() {
  return createServer((req, res) => {
    const ok = ['GET', 'HEAD'].includes(req.method) && ['/', '/ping'].includes(req.url);
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(ok ? 'WA RadioBot process running\n' : 'Not found\n');
  });
}

// Separate startup from connection so the adapter can be verified completely offline.
export function bindBot(sock, auth, botNumber, handleSong, log = console.log) {
  let requested = false;
  let pending = Promise.resolve();
  sock.ev.on('creds.update', () => auth.saveCreds().catch(() => {
    log('Session save failed. Check the configured session store.');
  }));
  sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect, passkeyRequired }) => {
    if (passkeyRequired) log('WhatsApp requested a passkey. This pairing cannot complete automatically.');
    if (connection === 'open') {
      try {
        await auth.saveCreds();
        log(auth.backend === 'postgres' ? 'WhatsApp connected. Login saved in encrypted PostgreSQL storage.' :
          'WhatsApp connected. Login saved in local SQLite storage.');
      } catch { log('WhatsApp connected, but the login could not be saved.'); }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) log(auth.backend === 'postgres' ?
        'WhatsApp logged out. To pair again use a new SESSION_NAME with SESSION_IMPORT_LOCAL=off.' :
        'Logged out. Stop the process, move the old session aside and pair again.');
      else if (code === DisconnectReason.connectionReplaced) log('Another connection replaced this one. Use one running instance.');
      else if (code !== DisconnectReason.restartRequired) log('WhatsApp disconnected. Status ' + (code ?? 'unknown'));
    }
    if (!qr || requested || auth.state.creds.account) return;
    requested = true;
    try {
      const code = await sock.requestPairingCode(botNumber);
      log('Private pairing code for the bot phone (never share): ' + code);
    } catch {
      log('Pairing code request failed. Check BOT_NUMBER, then restart after a short wait.');
    }
  });
  sock.ev.on('messages.upsert', event => {
    if (event.type !== 'notify' || event.requestId != null) return;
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
  const logger = DEFAULT_CONNECTION_CONFIG.logger.child({}, { level: 'silent' });
  const sock = makeWASocket({
    auth: auth.state,
    autoConnect: false,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    enableRecentMessageCache: true,
    logger
  });
  bindBot(sock, auth, botNumber, createSongHandler({ ownerNumber }));
  const server = healthServer();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.PORT ? '0.0.0.0' : '127.0.0.1', () => console.log('Health check on port ' + port + ' at /ping'));
  async function stop() {
    if (stopping) return;
    stopping = true;
    server.close();
    try { await sock.destroy(); }
    finally { await auth.close(); }
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await sock.connect();
  } catch {
    if (!stopping) {
      console.error('Connection stopped. Verify the network and pairing, then restart.');
      process.exitCode = 1;
      await stop();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('Startup failed:', error.message);
    process.exitCode = 1;
  });
}
