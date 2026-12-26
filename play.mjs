// Add this handler to an existing Baileys bot, or use bot.mjs to run it alone.
import { mkdir, readdir, lstat, writeFile, link, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { downloadMediaMessage, getAudioDuration, getAudioMimetype } from 'baileys';

import { catalogMessage, createCommons, MAX_BYTES, normalize } from './commons.mjs';
const SAVE_HELP = 'In our private chat, attach an MP3 as a Document with the caption .save My Song. Or reply to your recent MP3 with .save My Song.';
const SIZE_HELP = 'Choose an MP3 of up to 16 MiB.';
const HELP = 'Type .play followed by a title, for example .play Emotional Piano. Use .songs in our private chat to see saved names.';

export function phone(value, label = 'OWNER_NUMBER') {
  const n = String(value ?? '').trim().replace(/^\+/, '');
  if (!/^[1-9]\d{6,14}$/.test(n)) throw new Error(`Set ${label} to your country code and phone number, digits only.`);
  return n;
}

function queryMatches(tracks, input) {
  const q = normalize(input);
  if (!q) return [];
  // Prefer identical filenames, then punctuation-insensitive matches, then partial names.
  const exactName = input.replace(/\.mp3$/i, '').toLowerCase().normalize('NFC');
  const byName = tracks.filter(t => t.title.toLowerCase().normalize('NFC') === exactName);
  if (byName.length) return byName;
  const exact = tracks.filter(t => t.id === q);
  if (exact.length) return exact;
  const words = q.split(' ');
  return tracks.filter(t => words.every(w => t.id.includes(w)));
}

function showTracks(tracks) {
  const list = tracks.slice(0, 10).map(t => '• ' + t.title).join('\n');
  return tracks.length > 10 ? list + '\n… and ' + (tracks.length - 10) + ' more. Type more of the name.' : list;
}

// Only the envelope identifies the sender. Never use a quoted person's ID.
function numberFromJid(jid) {
  return /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid ?? '')?.[1];
}

async function isOwner(sock, key, group, owner) {
  const sender = group ? key.participant : key.remoteJid;
  const alt = group ? key.participantAlt : key.remoteJidAlt;
  const pn = numberFromJid(sender);
  if (pn) return pn === owner;
  if (!/^\d+(?::\d+)?@lid$/.test(sender ?? '')) return false;
  const alternate = numberFromJid(alt);
  if (alternate) return alternate === owner;
  const store = sock.signalRepository?.lidMapping;
  const mapped = await store?.getPNForLID?.(sender);
  return numberFromJid(mapped) === owner;
}

function unwrap(message) {
  let body = message;
  // Do not store view-once messages, edits or quoted payloads.
  for (let i = 0; i < 4; i++) {
    const inner = body?.ephemeralMessage?.message ?? body?.documentWithCaptionMessage?.message;
    if (!inner) break;
    body = inner;
  }
  return body ?? {};
}

function isMp3Upload(body) {
  const media = body.documentMessage ?? body.audioMessage;
  return media && !media.ptt && !media.viewOnce &&
    (/^audio\/(?:mpeg|mp3)(?:;|$)/i.test(media.mimetype ?? '') || /\.mp3$/i.test(media.fileName ?? ''));
}

async function inspectMp3(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) return { error: SIZE_HELP };
  if (await getAudioMimetype(path) !== 'audio/mpeg') return { error: 'This file is not an MP3. Check its audio format.' };
  const duration = await getAudioDuration(path);
  if (!duration) return { error: 'I could not read this MP3. Try a fresh copy.' };
  return { seconds: Math.max(1, Math.round(duration)) };
}

async function storeUpload(message, title, dir, download) {
  const body = unwrap(message.message);
  const media = body.documentMessage ?? body.audioMessage;
  if (!isMp3Upload(body)) return SAVE_HELP;
  if (Number(media.fileLength) > MAX_BYTES) return SIZE_HELP;
  const stream = await download(message, 'stream', {});
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_BYTES) return SIZE_HELP;
    chunks.push(chunk);
  }
  if (media.fileLength && Number(media.fileLength) !== size) return 'Incomplete upload. Please resend the MP3.';
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  const target = join(dir, title + '.mp3');
  try {
    await writeFile(temp, Buffer.concat(chunks, size), { flag: 'wx', mode: 0o600 });
    const check = await inspectMp3(temp);
    if (check.error) return check.error;
    // Publish the validated file atomically, without replacing an existing song.
    await link(temp, target);
    return 'Saved. Send .play ' + title + ' in the chat where you want the audio.';
  } catch (err) {
    if (err.code === 'EEXIST') return 'That name is taken. Choose a different title.';
    throw err;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export function createSongHandler({
  ownerNumber = process.env.OWNER_NUMBER,
  songsDir = process.env.SONGS_DIR || './songs',
  uploadDir = join(process.env.DATA_DIR || './data', 'uploads'),
  download = downloadMediaMessage,
  online = !/^(off|0|false|no)$/i.test(process.env.ONLINE_SEARCH || ''),
  fetchImpl = globalThis.fetch
} = {}) {
  const owner = phone(ownerNumber);
  const folders = [...new Set([resolve(songsDir), resolve(uploadDir)])];
  const seen = new Set();
  const recent = new Map();
  const commons = online ? createCommons(fetchImpl) : null;
  const searches = new Map();

  async function onlineRequest(sock, msg, command, input, reply) {
    if (!commons) return reply('Online search is disabled. Use .songs in our private chat.');
    const jid = msg.key.remoteJid;
    const choice = command === 'play' && /^#(\d+)$/.exec(input);
    let content;
    try {
      let track;
      if (choice) {
        const cached = searches.get(jid);
        if (cached && Date.now() - cached.time < 300000) track = cached.tracks[Number(choice[1]) - 1];
        if (!track) return reply('Use .search followed by a song title in this chat, then choose a listed number within 5 minutes.');
      } else {
        if (command === 'search') searches.delete(jid);
        const tracks = await commons.search(input);
        if (!tracks.length && normalize(input) === 'cached') return reply('There are no recently downloaded tracks in memory. Try .search freepd or use .songs privately.');
        if (!tracks.length) return reply('No matching CC0 MP3 found. Try a shorter title or send your own MP3 privately with .save followed by its name.');
        if (command === 'search') {
          searches.set(jid, { tracks, time: Date.now() });
          if (searches.size > 32) searches.delete(searches.keys().next().value);
          const lines = tracks.map((t, i) => {
            const time = Math.floor(t.duration / 60) + ':' + String(t.duration % 60).padStart(2, '0');
            return (i + 1) + '. ' + t.title + ' (' + time + ')';
          });
          const heading = normalize(input) === 'cached' ? 'Recently downloaded' :
            tracks.every(t => t.provider === 'FreePD') ? 'FreePD' : 'Online catalog';
          const browse = /^freepd(?: (\d+))?$/.exec(normalize(input));
          const page = Number(browse?.[1] || 1);
          const more = browse && page < 10 ? '\nNext page · .search freepd ' + (page+1) : '';
          return reply(heading + ' · CC0\n' + lines.join('\n') + '\n\nSend .play #1 for the first result. Choices expire in 5 minutes.' + more);
        }
        track = tracks[0];
      }
      content = await commons.temporaryMp3(track, inspectMp3);
    } catch (err) {
      return reply(catalogMessage(err));
    }
    // Delivery is outside the lookup error handler. Never retry an uncertain WhatsApp send.
    await sock.sendMessage(jid, content, { quoted: msg });
    return true;
  }

  async function catalog() {
    const tracks = [];
    for (const folder of folders) {
      let files;
      try { files = await readdir(folder, { withFileTypes: true }); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      for (const file of files) {
        if (!file.isFile() || file.name.startsWith('.') || !/\.mp3$/i.test(file.name)) continue;
        const title = file.name.slice(0, -4);
        if (normalize(title)) tracks.push({ title, id: normalize(title), path: join(folder, file.name) });
      }
    }
    return tracks.sort((a, b) => a.title.localeCompare(b.title));
  }

  // Returns true for handled commands. False lets your other commands run normally.
  return async function handleSong(sock, msg) {
    const key = msg?.key;
    const jid = key?.remoteJid;
    if (!jid || !key.id || key.fromMe) return false;
    const group = jid.endsWith('@g.us');
    if (!group && !/^\d+(?::\d+)?@(?:s\.whatsapp\.net|lid)$/.test(jid)) return false;
    const body = unwrap(msg.message);
    const text = body.conversation || body.extendedTextMessage?.text || body.documentMessage?.caption || '';
    const match = /^\.(play|songs|save|search)(?:\s+([\s\S]*))?$/i.exec(text.trim());
    const upload = !group && isMp3Upload(body);
    if (!match && !upload) return false;
    if (!await isOwner(sock, key, group, owner)) return false;
    const ref = jid + '/' + key.id;
    if (seen.has(ref)) return Boolean(match);
    seen.add(ref);
    if (seen.size > 512) seen.delete(seen.values().next().value);
    if (upload) {
      recent.set(ref, { msg, time: Date.now() });
      if (recent.size > 8) recent.delete(recent.keys().next().value);
    }
    if (!match) return false;
    const command = match[1].toLowerCase();
    const input = (match[2] ?? '').trim();
    const reply = async text => {
      await sock.sendMessage(jid, { text }, { quoted: msg });
      return true;
    };
    if (group && (command === 'save' || command === 'songs')) return reply('Use .' + command + ' in our private chat.');
    if (command === 'play' && !normalize(input)) return reply(HELP);
    if (input.length > 255 || /[\\/]/.test(input)) return reply('Use just the song title, without a link or folder name.');

    if (command === 'search' && !normalize(input)) return reply('Try .search piano and choose a result with .play #1.');
    try {
      if (command === 'search' || (command === 'play' && /^#\d+$/.test(input))) {
        return await onlineRequest(sock, msg, command, input, reply);
      }
      const tracks = await catalog();
      if (command === 'save') {
        const quotedId = body.extendedTextMessage?.contextInfo?.stanzaId;
        const cached = quotedId && recent.get(jid + '/' + quotedId);
        const source = upload ? msg : cached && Date.now() - cached.time < 600000 ? cached.msg : undefined;
        if (!source) return reply(SAVE_HELP);
        const title = input.normalize('NFC').replace(/\.mp3$/i, '').trim();
        if (!normalize(title) || title.startsWith('.') || /[<>:"|?*\x00-\x1f\x7f]/.test(title)
            || Buffer.byteLength(title) > 220) return reply('Use a short title, for example .save My Song');
        if (tracks.some(t => t.id === normalize(title))) return reply('That name is taken. Choose a different title.');
        await mkdir(uploadDir, { recursive: true, mode: 0o700 });
        const result = await storeUpload(source, title, uploadDir, download);
        return reply(result);
      }
      const found = input ? queryMatches(tracks, input) : tracks;
      if (command === 'play' && !found.length && online) return await onlineRequest(sock, msg, command, input, reply);
      if (!tracks.length) return reply(group ? 'No MP3s saved yet. Add one in our private chat.' : SAVE_HELP);
      if (!found.length) return reply('No matching MP3. Use .songs in our private chat to check the saved names.');
      if (command === 'songs') return reply('Saved MP3s\n' + showTracks(found) + '\n\nSend .play followed by a title.');
      if (found.length > 1) return reply('More than one match. Send .play with the full title.\n' + showTracks(found));

      const track = found[0];
      const check = await inspectMp3(track.path);
      if (check.error) return reply(check.error);
      // Always address the originating chat. Group participant is only for authorization.
      await sock.sendMessage(jid, {
        audio: { url: track.path },
        mimetype: 'audio/mpeg',
        seconds: check.seconds,
        ptt: false
      }, { quoted: msg });
      return true;
    } catch (err) {
      console.error('Song command failed', command, err.code ?? err.name);
      return reply(command === 'save' ? 'Could not save the MP3. Check storage and resend the document.'
        : 'Could not send the track. Check the file and the bot connection, then try again.');
    }
  };
}
