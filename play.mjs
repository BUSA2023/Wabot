// Add this handler to an existing Baileys bot, or use bot.mjs to run it alone.
import { mkdir, readdir, lstat, writeFile, link, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { downloadMediaMessage, getAudioDuration, getAudioMimetype } from 'baileys';

import { createVideoSearch, videoId, watchPage, musicSearchPage } from './youtube.mjs';
import { catalogMessage, createCommons, MAX_BYTES, normalize } from './commons.mjs';

const SAVE_HELP = 'In our private chat, attach an MP3 as a Document with the caption .save My Song. Or reply to your recent MP3 with .save My Song.';
const SIZE_HELP = 'Choose an MP3 of up to 16 MiB.';
const HELP = 'Try .play Emotional Piano for audio, or .yt followed by a song title for a YouTube link. Use .songs privately to see saved names.';

export function phone(value, label = 'OWNER_NUMBER') {
  const n = String(value ?? '').trim().replace(/^\+/, '');
  if (!/^[1-9]\d{6,14}$/.test(n)) throw new Error(`Set ${label} to your country code and phone number, digits only.`);
  return n;
}

// ============================================================================
// LISTENING LINKS & LOCAL CATALOG HELPERS
// ============================================================================

// Resolve text and links only. Never request artwork, previews or audio from the store.
function compact(title) {
  return normalize(title).replaceAll(' ', '');
}

function cleanLabel(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 155);
}

function storeMatch(rows, query) {
  const q = compact(query);
  let best;
  for (const row of rows.slice(0, 12)) {
    if (row?.kind !== 'song' || !Number.isSafeInteger(row.trackId)) continue;
    const title = cleanLabel(row.trackName);
    const artist = cleanLabel(row.artistName);
    if (!title || !artist || /:\/\/|www\.|@/i.test(title + artist)) continue;
    // Be conservative about similar songs, e.g. karaoke and alternate mixes.
    const original = compact(title);
    const base = compact(title.replace(/\s*[\[(]from\s+.+[\])]\s*$/i, ''));
    const by = compact(artist);
    const score = q === original ? 4 : q === base ? 3 :
      [original + by, by + original, base + by, by + base].includes(q) ? 2 : 0;
    if (!score || (best && best.score >= score)) continue;
    let url;
    try { url = new URL(row.trackViewUrl); } catch { continue; }
    if (url.origin !== 'https://music.apple.com' || url.username || url.password) continue;
    const id = String(row.trackId);
    if (/^\/in\/album\/[^/]+\/\d+$/.test(url.pathname) && url.searchParams.get('i') === id) {
      url.search = '?i=' + id;
    } else if (/^\/in\/song\/[^/]+\/\d+$/.test(url.pathname) && url.pathname.endsWith('/' + id)) {
      url.search = '';
    } else continue;
    url.hash = '';
    best = { title, artist, link: url.href, score };
  }
  return best;
}

function createListeningLinks(request, findVideo) {
  const known = new Map();
  const pending = new Map();
  const calls = [];
  let pausedUntil = 0;

  async function resolveTitle(q) {
    const now = Date.now();
    const entry = known.get(q);
    if (entry && entry.until > now) return entry.match;
    while (calls.length && now - calls[0] >= 60000) calls.shift();
    if (now < pausedUntil || calls.length >= 15) return null;
    calls.push(now);
    const url = new URL('https://itunes.apple.com/search');
    url.search = new URLSearchParams({ term: q, country: 'IN', media: 'music', entity: 'song', limit: '10' });
    const res = await request(url.href, {
      redirect: 'error', signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' }
    });
    if (res.status === 429 || res.status === 503) {
      const raw = res.headers.get('retry-after') || '';
      const until = /^\d+$/.test(raw) ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
      pausedUntil = Math.max(Date.now() + 60000, Number.isFinite(until) ? until : 0);
    }
    const max = 256 * 1024;
    if (res.status !== 200 || !res.body || Number(res.headers.get('content-length')) > max ||
        !/^(?:application\/json|text\/javascript|application\/javascript)(?:;|$)/i.test(res.headers.get('content-type') || '')) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > max) return null;
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!Array.isArray(data.results)) return null;
    const match = storeMatch(data.results, q);
    known.set(q, { match, until: now + (match ? 3600000 : 300000) });
    if (known.size > 128) known.delete(known.keys().next().value);
    return match;
  }

  return async title => {
    const q = normalize(title);
    if (!q) return '';
    if (!pending.has(q)) {
      pending.set(q, resolveTitle(q).catch(() => null).finally(() => pending.delete(q)));
    }
    const track = await pending.get(q);
    const search = musicSearchPage(q);
    const youtube = await findVideo(q, track?.artist);
    const lines = [];
    if (track) lines.push(track.title + ' — ' + track.artist, '');
    if (youtube) lines.push('Open on YouTube', youtube);
    else lines.push('Search YouTube Music', search);
    if (track) lines.push('', 'Open in Apple Music', track.link);
    return lines.join('\n');
  };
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
  const folded = compact(q);
  const bySpelling = tracks.filter(t => compact(t.title) === folded);
  if (bySpelling.length) return bySpelling;
  const words = q.split(' ');
  // Also find O.M, O M and OM when someone includes the artist in the filename.
  const key = s => s.replace(/\b([a-z]) ([a-z])\b/g, '$1$2');
  const joined = key(q);
  return tracks.filter(t => (' ' + key(t.id) + ' ').includes(' ' + joined + ' ') ||
    words.every(w => w.length <= 2 ? t.id.split(' ').includes(w) : t.id.includes(w)));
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

// ============================================================================
// MAIN SONG HANDLER
// ============================================================================

export function createSongHandler({
  ownerNumber = process.env.OWNER_NUMBER,
  songsDir = process.env.SONGS_DIR || './songs',
  uploadDir = join(process.env.DATA_DIR || './data', 'uploads'),
  download = downloadMediaMessage,
  online = !/^(off|0|false|no)$/i.test(process.env.ONLINE_SEARCH || ''),
  fetchImpl = globalThis.fetch,
  listenLinks = !/^(off|0|false|no)$/i.test(process.env.LISTEN_LINKS || ''),
  youtubeSearch = !/^(off|0|false|no)$/i.test(process.env.YOUTUBE_SEARCH || ''),
  playAsFile = /^(on|1|true|yes)$/i.test(process.env.PLAY_AS_FILE || ''),
  youtubeApiKey = process.env.YOUTUBE_API_KEY,
  youtubeRegion = process.env.YOUTUBE_REGION || 'IN',
} = {}) {
  const owner = phone(ownerNumber);

  const folders = [...new Set([resolve(songsDir), resolve(uploadDir)])];
  const seen = new Set();
  const recent = new Map();
  const commons = online ? createCommons(fetchImpl) : null;
  const searches = new Map();
  const findVideo = createVideoSearch(online && listenLinks && youtubeSearch, {
    apiKey: youtubeApiKey, region: youtubeRegion, fetchImpl
  });
  const listen = online && listenLinks ? createListeningLinks(fetchImpl, findVideo) : null;
  let importSession;

  /**
   * Sends a reaction emoji to the command message (pass '' to remove the reaction).
   */
  async function react(sock, msg, emoji) {
    if (sock.status !== 'open') return;
    try {
      await sock.sendMessage(msg.key.remoteJid, {
        react: { text: emoji, key: msg.key }
      });
    } catch {
      // Reactions are non-critical; never fail the command if a reaction fails
    }
  }

  async function offerLinks(title, reply, reason) {
    if (!listen || !normalize(title)) return reply(reason);
    const links = await listen(title);
    return reply(links + (reason ? '\n\n' + reason : ''));
  }

  const noFile = 'No saved or matching CC0 MP3. Add a shareable MP3 privately using .save and the title.';
  function formatTrack(content, title, fileMode) {
    if (!fileMode) return content;
    const name = title.replace(/[<>:"/\\|?*\u0000-\u001F]/gu, ' ').trim().slice(0,150) || 'Track';
    return {document:content.audio, mimetype:'audio/mpeg', fileName:name + '.mp3'};
  }
  async function onlineRequest(sock, msg, command, input, reply, fileMode) {
    if (!commons) return reply('Online search is disabled. Use .songs in our private chat.');
    const jid = msg.key.remoteJid;
    const choice = command === 'play' && /^#(\d+)$/.exec(input);
    let content;
    let requestedTitle = input;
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
        if (!tracks.length && fileMode) return reply(noFile);
        if (!tracks.length) return offerLinks(input, reply, listen ?
          'For an MP3 reply, send a copy you can share in our private chat with .save followed by the title.' :
          'No matching CC0 MP3 found. Try a shorter title or send your own MP3 privately with .save followed by its name.');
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
          const more = browse && page < 10 ? '\nNext page · .search freepd ' + (page + 1) : '';
          return reply(heading + ' · CC0\n' + lines.join('\n') + '\n\nSend .play #1 for the first result. Choices expire in 5 minutes.' + more);
        }
        track = tracks[0];
      }
      requestedTitle = track.title;
      await react(sock, msg, '⬇️');
      content = await commons.temporaryMp3(track, inspectMp3);
    } catch (err) {
      await react(sock, msg, '❌');
      const reason = catalogMessage(err);
      if (/^(cached|freepd)( \d+)?$/.test(normalize(input))) return reply(reason);
      if (fileMode) return reply(reason);
      return offerLinks(requestedTitle, reply, reason);
    }
    // Delivery is outside the lookup error handler. Never retry an uncertain WhatsApp send.
    await react(sock, msg, '⬆️');
    await sock.sendMessage(jid, formatTrack(content,requestedTitle,fileMode), { quoted: msg });
    await react(sock, msg, '✅');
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
    const match = /^\.(play|mp3|songs|save|search|listen|yt|import)(?:\s+([\s\S]*))?$/i.exec(text.trim());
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
    // Only a private, time-limited import that the owner explicitly enabled may
    // save uncaptioned MP3 documents. Voice notes, group files and other DMs are ignored.
    const filename = body.documentMessage?.fileName;
    const importing = !match && upload && importSession?.jid === jid &&
      importSession.until > Date.now() && !text.trim() && typeof filename === 'string' && /\.mp3$/i.test(filename);
    if (!match && !importing) return false;
    const action = importing ? 'save' : match[1].toLowerCase();
    const fileMode = action === 'mp3' || (action === 'play' && playAsFile);
    const command = action === 'mp3' ? 'play' : action;
    const input = importing ? filename.trim() : (match[2] ?? '').trim();
    const reply = async text => {
      await sock.sendMessage(jid, { text, linkPreview: null }, { quoted: msg });
      return true;
    };
    if (group && ['save', 'songs', 'import'].includes(command)) return reply('Use .' + command + ' in our private chat.');
    if (command === 'import') {
      if (input.toLowerCase() === 'off') {
        importSession = undefined;
        return reply('MP3 import is off.');
      }
      if (input.toLowerCase() !== 'on') return reply('Send .import on to save MP3 documents for 10 minutes, or .import off to finish.');
      importSession = { jid, until: Date.now() + 600000 };
      return reply('For 10 minutes, I will save MP3 documents you send here without captions. Use filenames as song titles. Only add music you can share. Send .import off to finish.');
    }
    if (command === 'play' && !normalize(input)) return reply(HELP);

    // Convert supplied YouTube URLs into clean watch links. A matching upload wins for .play.
    if ((command === 'play' || command === 'listen' || command === 'yt') && /^https?:/i.test(input)) {
      const id = input.length <= 2048 && videoId(input);
      if (!id) return reply('Use a song title or a valid HTTPS YouTube video link.');
      // An owner can associate a private MP3 by putting [VIDEO_ID] in its filename.
      if (command === 'play') {
        try {
          const tagged = (await catalog()).filter(t => t.title.endsWith('[' + id + ']') || t.title === id);
          if (tagged.length > 1) return reply('Multiple saved tracks use this video ID. Send the full song name.');
          if (tagged.length === 1) {
            const check = await inspectMp3(tagged[0].path);
            if (check.error) return reply(check.error);
            await react(sock, msg, '⬆️');
            await sock.sendMessage(jid, formatTrack({ audio: { url: tagged[0].path }, mimetype: 'audio/mpeg', ptt: false, seconds: check.seconds },tagged[0].title,fileMode), { quoted: msg });
            await react(sock, msg, '✅');
            return true;
          }
        } catch {
          await react(sock, msg, '❌');
          return reply('Could not send the matching MP3. Check the connection and file.');
        }
      }
      if (fileMode) return reply(noFile);
      if (!listen) return reply('There is no saved file for that video ID. Listening links are switched off.');
      return reply('Open on YouTube\n' + watchPage(id));
    }

    if (input.length > 255 || /[\\/]/.test(input)) return reply('Use just the song title, without a link or folder name.');

    if (command === 'yt') {
      if (!listen) return reply('Listening links are switched off.');
      if (!normalize(input)) return reply('Try .yt OM Special Duty');
      const url = await findVideo(input);
      return reply(url ? 'Open on YouTube\n' + url : 'Search YouTube Music\n' + musicSearchPage(input));
    }
    if (command === 'listen') {
      if (!listen) return reply('Listening links are switched off.');
      if (!normalize(input)) return reply('Try .listen OM Special Duty');
      return offerLinks(input, reply, '');
    }
    if (command === 'search' && !normalize(input)) return reply('Try .search piano and choose a result with .play #1.');
    try {
      if (command === 'search' || (command === 'play' && /^#\d+$/.test(input))) {
        return await onlineRequest(sock, msg, command, input, reply, fileMode);
      }
      const tracks = await catalog();
      if (command === 'save') {
        const quotedId = body.extendedTextMessage?.contextInfo?.stanzaId;
        const cached = quotedId && recent.get(jid + '/' + quotedId);
        const source = upload ? msg : cached && Date.now() - cached.time < 600000 ? cached.msg : undefined;
        if (!source) return reply(SAVE_HELP);
        const title = input.normalize('NFC').replace(/\.mp3$/i, '').trim();
        if (!normalize(title) || title.startsWith('.') || title.endsWith('.') || /^#\d+$/.test(title) || /[<>:"|?*\x00-\x1f\x7f]/.test(title)
            || Buffer.byteLength(title) > 220) return reply('Use a short title, for example .save My Song');
        if (tracks.some(t => t.id === normalize(title) || compact(t.id) === compact(title))) return reply('That name is taken. Choose a different title.');
        await mkdir(uploadDir, { recursive: true, mode: 0o700 });
        const result = await storeUpload(source, title, uploadDir, download);
        return reply(importing && result.startsWith('Saved.') ? 'Saved · ' + title : result);
      }

      const found = input ? queryMatches(tracks, input) : tracks;

      if (command === 'play' && !found.length) {
        if (online) return await onlineRequest(sock, msg, command, input, reply, fileMode);
      }

      if (!tracks.length) return reply(group ? 'No MP3s saved yet. Add one in our private chat.' : SAVE_HELP);
      if (!found.length) return reply('No matching MP3. Use .songs in our private chat to check the saved names.');
      if (command === 'songs') return reply('Saved MP3s\n' + showTracks(found) + '\n\nSend .play followed by a title.');
      if (found.length > 1) return reply('More than one match. Send .play with the full title.\n' + showTracks(found));

      const track = found[0];
      const check = await inspectMp3(track.path);
      if (check.error) return reply(check.error);
      // Always address the originating chat. Group participant is only for authorization.
      await react(sock, msg, '⬆️');
      await sock.sendMessage(jid, formatTrack({
        audio: { url: track.path },
        mimetype: 'audio/mpeg',
        seconds: check.seconds,
        ptt: false
      }, track.title, fileMode), { quoted: msg });
      await react(sock, msg, '✅');
      return true;
    } catch (err) {
      await react(sock, msg, '❌');
      console.error('Song command failed', command, err.code ?? err.name);
      return reply(command === 'save' ? 'Could not save the MP3. Check storage and resend the document.'
        : 'Could not send the track. Check the file and the bot connection, then try again.');
    }
  };
}
