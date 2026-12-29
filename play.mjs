// Add this handler to an existing Baileys bot, or use bot.mjs to run it alone.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, lstat, writeFile, link, unlink, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { downloadMediaMessage, getAudioDuration, getAudioMimetype } from 'baileys';

import { createVideoSearch, videoId, watchPage } from './youtube.mjs';
import { catalogMessage, createCommons, MAX_BYTES, normalize } from './commons.mjs';

const runExecFile = promisify(execFile);
const YT_DLP_CLI = fileURLToPath(new URL('./.yt-meta/yt_dlp/__main__.py', import.meta.url));
const YT_DLP_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB limit to protect Render free-tier RAM
const RUNTIME_COOKIES = join(process.env.DATA_DIR || tmpdir(), 'wabot-yt-cookies.txt');
const DEFAULT_RAPIDAPI_HOST = 'youtube-to-mp315.p.rapidapi.com';

const SAVE_HELP = 'In our private chat, attach an MP3 as a Document with the caption .save My Song. Or reply to your recent MP3 with .save My Song.';
const SIZE_HELP = 'Choose an MP3 of up to 16 MiB.';
const HELP = 'Type .play followed by a song name or YouTube link, for example .play Emotional Piano. Use .songs in our private chat to see saved names.';

export function phone(value, label = 'OWNER_NUMBER') {
  const n = String(value ?? '').trim().replace(/^\+/, '');
  if (!/^[1-9]\d{6,14}$/.test(n)) throw new Error(`Set ${label} to your country code and phone number, digits only.`);
  return n;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================================
// RAPIDAPI AUDIO DOWNLOADER (youtube-to-mp315)
// ============================================================================

/**
 * Converts a YouTube URL to MP3 via RapidAPI (POST /download?url=...&format=mp3 -> poll GET /status/{id})
 * and downloads the finished MP3 into a fresh temp folder.
 */
async function downloadAudioWithRapidApi(youtubeUrl, fetchImpl) {
  const apiKey = process.env.RAPIDAPI_KEY?.trim();
  const apiHost = (process.env.RAPIDAPI_HOST || DEFAULT_RAPIDAPI_HOST).trim();
  if (!apiKey) throw new Error('RAPIDAPI_KEY is not set.');

  const headers = {
    'x-rapidapi-key': apiKey,
    'x-rapidapi-host': apiHost
  };

  // 1. Start conversion job (send url & format as query parameters)
  const downloadEndpoint = new URL(`https://${apiHost}/download`);
  downloadEndpoint.searchParams.set('url', youtubeUrl);
  downloadEndpoint.searchParams.set('format', 'mp3');

  const startRes = await fetchImpl(downloadEndpoint.href, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(20000)
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => '');
    throw new Error(`RapidAPI /download failed (HTTP ${startRes.status}): ${errText.slice(0, 140)}`);
  }

  let job = await startRes.json();
  const jobId = job?.id;
  if (!jobId) {
    throw new Error('RapidAPI did not return a conversion job ID.');
  }

  // 2. Poll GET /status/{id} until status is AVAILABLE (up to ~60 seconds)
  let status = String(job.status || '').toUpperCase();
  let downloadUrl = job.downloadUrl || '';
  let title = job.title || '';

  for (let attempt = 0; attempt < 24; attempt++) {
    if (/^(AVAILABLE|COMPLETED|DONE|SUCCESS)$/.test(status)) break;
    if (/^(FAILED|ERROR|CANCELLED)$/.test(status)) {
      throw new Error(`RapidAPI conversion failed (status: ${status}).`);
    }

    await sleep(2500);

    const statusRes = await fetchImpl(`https://${apiHost}/status/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000)
    });

    if (!statusRes.ok) {
      const errText = await statusRes.text().catch(() => '');
      throw new Error(`RapidAPI /status failed (HTTP ${statusRes.status}): ${errText.slice(0, 140)}`);
    }

    job = await statusRes.json();
    status = String(job?.status || '').toUpperCase();
    if (job?.downloadUrl) downloadUrl = job.downloadUrl;
    if (job?.title) title = job.title;
  }

  if (!/^(AVAILABLE|COMPLETED|DONE|SUCCESS)$/.test(status)) {
    throw new Error(`Conversion timed out (last status: ${status || 'unknown'}).`);
  }
  if (!downloadUrl) {
    throw new Error('RapidAPI finished conversion but did not return a downloadUrl.');
  }

  // 3. Download the MP3 file into a temporary directory
  const tempDir = await mkdtemp(join(tmpdir(), 'wabot-api-'));
  try {
    const fileRes = await fetchImpl(downloadUrl, {
      signal: AbortSignal.timeout(60000)
    });

    if (!fileRes.ok || !fileRes.body) {
      throw new Error(`Could not fetch converted MP3 (HTTP ${fileRes.status}).`);
    }

    const contentLength = Number(fileRes.headers.get('content-length') || 0);
    if (contentLength > YT_DLP_MAX_BYTES) {
      await fileRes.body.cancel().catch(() => {});
      const mb = (contentLength / (1024 * 1024)).toFixed(1);
      throw new Error(`Converted MP3 is ${mb} MB, exceeding the 25 MB limit.`);
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of fileRes.body) {
      size += chunk.length;
      if (size > YT_DLP_MAX_BYTES) {
        throw new Error('Converted MP3 exceeds the 25 MB limit.');
      }
      chunks.push(chunk);
    }

    if (size === 0) {
      throw new Error('Converted MP3 file is empty (0 bytes).');
    }

    const filePath = join(tempDir, 'audio.mp3');
    await writeFile(filePath, Buffer.concat(chunks, size));

    let seconds;
    try {
      const dur = await getAudioDuration(filePath);
      if (dur && Number.isFinite(dur)) seconds = Math.max(1, Math.round(dur));
    } catch {
      // Duration metadata is optional
    }

    return {
      tempDir,
      filePath,
      ext: '.mp3',
      mimetype: 'audio/mpeg',
      seconds,
      title
    };
  } catch (err) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ============================================================================
// YT-DLP AUDIO DOWNLOADER (FALLBACK WHEN RAPIDAPI_KEY IS NOT SET)
// ============================================================================

/**
 * Maps downloaded audio file extensions to WhatsApp-compatible MIME types.
 */
function audioMimeFromExt(ext) {
  switch (ext.toLowerCase()) {
    case '.m4a':
    case '.mp4':
      return 'audio/mp4';
    case '.mp3':
      return 'audio/mpeg';
    case '.ogg':
    case '.opus':
      return 'audio/ogg; codecs=opus';
    case '.webm':
      return 'audio/webm';
    default:
      return 'audio/mp4';
  }
}

/**
 * Builds a clean environment object for spawning python3 / yt-dlp safely.
 */
function safeExecEnv() {
  const env = {};
  const allowed = [
    'PATH', 'HOME', 'LANG', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY',
    'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'
  ];
  for (const name of allowed) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

/**
 * Maintains a persistent writable copy of cookies.txt so yt-dlp can save
 * rotated YouTube session tokens instead of reusing stale tokens on every run.
 */
async function getWritableCookiesPath() {
  const sourcePath = process.env.YT_COOKIES_FILE || fileURLToPath(new URL('./cookies.txt', import.meta.url));
  if (!sourcePath || !existsSync(sourcePath)) return null;

  let shouldCopy = !existsSync(RUNTIME_COOKIES);
  if (!shouldCopy) {
    const [srcStat, dstStat] = await Promise.all([lstat(sourcePath), lstat(RUNTIME_COOKIES)]);
    if (srcStat.mtimeMs > dstStat.mtimeMs) shouldCopy = true;
  }

  if (shouldCopy) {
    await mkdir(process.env.DATA_DIR || tmpdir(), { recursive: true }).catch(() => {});
    await copyFile(sourcePath, RUNTIME_COOKIES);
  }
  return RUNTIME_COOKIES;
}

/**
 * Downloads audio for a song query or YouTube URL using yt-dlp into a fresh temp folder.
 */
async function downloadAudioWithYtDlp(target, isUrl = false) {
  const tempDir = await mkdtemp(join(tmpdir(), 'wabot-yt-'));
  const outTemplate = join(tempDir, 'audio.%(ext)s');
  const searchTarget = isUrl ? target : `ytsearch1:${target}`;

  const writableCookies = await getWritableCookiesPath();
  const useBundled = existsSync(YT_DLP_CLI);
  const command = useBundled
    ? (process.platform === 'win32' ? 'python' : 'python3')
    : 'yt-dlp';

  const clientAttempts = process.env.YT_PLAYER_CLIENTS
    ? [{ clients: process.env.YT_PLAYER_CLIENTS, useCookies: true }]
    : [
        { clients: 'tv', useCookies: true },
        { clients: 'android_vr', useCookies: false }
      ];

  let lastErr;
  let downloaded;

  try {
    for (const attempt of clientAttempts) {
      const existing = await readdir(tempDir);
      for (const f of existing) {
        if (f.startsWith('audio.')) {
          await unlink(join(tempDir, f)).catch(() => {});
        }
      }

      const ytdlpArgs = [
        '--ignore-config',
        '--no-plugin-dirs',
        '--no-cache-dir',
        '--no-playlist',
        '--no-progress',
        '--js-runtimes', 'node',
        '--remote-components', 'ejs:github',
        '--socket-timeout', '20',
        '--retries', '1',
        '--sleep-requests', '1.5',
        '--max-filesize', '25M',
        '-f', 'bestaudio[ext=m4a][filesize<25M]/bestaudio[filesize<25M]/bestaudio[ext=m4a]/bestaudio/best[ext=mp4]/best',
        '-o', outTemplate
      ];

      if (attempt.clients) {
        ytdlpArgs.push('--extractor-args', `youtube:player_client=${attempt.clients}`);
      }
      if (attempt.useCookies && writableCookies) {
        ytdlpArgs.push('--cookies', writableCookies);
      }

      ytdlpArgs.push('--', searchTarget);

      const args = useBundled
        ? ['-I', YT_DLP_CLI, '--compat-options', 'no-certifi', ...ytdlpArgs]
        : ytdlpArgs;

      try {
        await runExecFile(command, args, {
          env: safeExecEnv(),
          timeout: 90000,
          maxBuffer: 1024 * 1024,
          shell: false,
          windowsHide: true,
          encoding: 'utf8'
        });

        const files = await readdir(tempDir);
        const audioFile = files.find(f => f.startsWith('audio.') && !f.endsWith('.part') && !f.endsWith('.ytdl'));
        if (!audioFile) {
          throw new Error('No audio file was downloaded (it may exceed 25 MB or be unavailable).');
        }

        const filePath = join(tempDir, audioFile);
        const stat = await lstat(filePath);
        if (!stat.isFile() || stat.size === 0) {
          throw new Error(`Empty audio file downloaded (${audioFile}, 0 bytes).`);
        }
        if (stat.size > YT_DLP_MAX_BYTES) {
          const mb = (stat.size / (1024 * 1024)).toFixed(1);
          throw new Error(`Downloaded file (${audioFile}) is ${mb} MB, exceeding the 25 MB limit.`);
        }

        downloaded = { filePath, audioFile };
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const msg = String(err.stderr || err.message || '');
        if (/HTTP Error 429|Too Many Requests/i.test(msg)) {
          throw new Error('YouTube is rate-limiting this server IP (HTTP 429). Wait 15–30 minutes before trying again.');
        }
        const retryable = /No player URL available|Requested format is not available|HTTP Error 403|Sign in to confirm|Empty audio file downloaded/i.test(msg);
        if (!retryable) throw err;
        console.warn(`yt-dlp attempt (${attempt.clients || 'default'}) failed:`, msg.trim());
      }
    }

    if (lastErr || !downloaded) throw lastErr || new Error('Audio download failed.');

    const ext = extname(downloaded.audioFile) || '.m4a';
    let seconds;
    try {
      const dur = await getAudioDuration(downloaded.filePath);
      if (dur && Number.isFinite(dur)) seconds = Math.max(1, Math.round(dur));
    } catch {
      // Duration metadata is optional
    }

    return {
      tempDir,
      filePath: downloaded.filePath,
      ext,
      mimetype: audioMimeFromExt(ext),
      seconds
    };
  } catch (err) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ============================================================================
// LISTENING LINKS & LOCAL CATALOG HELPERS
// ============================================================================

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
    const search = 'https://music.youtube.com/search?' + new URLSearchParams({ q });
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
  const exactName = input.replace(/\.mp3$/i, '').toLowerCase().normalize('NFC');
  const byName = tracks.filter(t => t.title.toLowerCase().normalize('NFC') === exactName);
  if (byName.length) return byName;
  const exact = tracks.filter(t => t.id === q);
  if (exact.length) return exact;
  const folded = compact(q);
  const bySpelling = tracks.filter(t => compact(t.title) === folded);
  if (bySpelling.length) return bySpelling;
  const words = q.split(' ');
  const key = s => s.replace(/\b([a-z]) ([a-z])\b/g, '$1$2');
  const joined = key(q);
  return tracks.filter(t => (' ' + key(t.id) + ' ').includes(' ' + joined + ' ') ||
    words.every(w => w.length <= 2 ? t.id.split(' ').includes(w) : t.id.includes(w)));
}

function showTracks(tracks) {
  const list = tracks.slice(0, 10).map(t => '• ' + t.title).join('\n');
  return tracks.length > 10 ? list + '\n… and ' + (tracks.length - 10) + ' more. Type more of the name.' : list;
}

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
  ytdlpDownload = !/^(off|0|false|no)$/i.test(process.env.YTDLP_DOWNLOAD || '')
} = {}) {
  const owner = phone(ownerNumber);
  const useRapidApi = Boolean(process.env.RAPIDAPI_KEY?.trim());
  console.log('audio downloader:', useRapidApi
    ? `RapidAPI (${process.env.RAPIDAPI_HOST || DEFAULT_RAPIDAPI_HOST})`
    : 'yt-dlp');

  const folders = [...new Set([resolve(songsDir), resolve(uploadDir)])];
  const seen = new Set();
  const recent = new Map();
  const commons = online ? createCommons(fetchImpl) : null;
  const searches = new Map();
  const findVideo = createVideoSearch(youtubeSearch);
  const listen = online && listenLinks ? createListeningLinks(fetchImpl, findVideo) : null;
  let importSession;

  /**
   * Sends a reaction emoji to the command message (pass '' to remove the reaction).
   */
  async function react(sock, msg, emoji) {
    try {
      await sock.sendMessage(msg.key.remoteJid, {
        react: { text: emoji, key: msg.key }
      });
    } catch {
      // Reactions are non-critical
    }
  }

  async function offerLinks(title, reply, reason) {
    if (!listen || !normalize(title)) return reply(reason);
    const links = await listen(title);
    return reply(links + (reason ? '\n\n' + reason : ''));
  }

  /**
   * Downloads audio via RapidAPI (if RAPIDAPI_KEY is set) or yt-dlp, then sends it to WhatsApp.
   */
  async function sendRemoteAudio(sock, msg, jid, target, displayName, isUrl, reply) {
    let dl;
    try {
      await react(sock, msg, '⬇️');

      if (useRapidApi) {
        let ytUrl = isUrl ? target : await findVideo(normalize(target));
        if (!ytUrl) {
          throw new Error('Could not find a YouTube link for that title. Try sending .play <YouTube URL>.');
        }
        dl = await downloadAudioWithRapidApi(ytUrl, fetchImpl);
      } else {
        dl = await downloadAudioWithYtDlp(target, isUrl);
      }

      const safeName = cleanLabel(dl.title || displayName || 'audio').replace(/[<>:"/\\|?*]/g, '').trim() || 'audio';
      const payload = {
        audio: { url: dl.filePath },
        mimetype: dl.mimetype,
        fileName: `${safeName}${dl.ext}`,
        ptt: false
      };
      if (dl.seconds) payload.seconds = dl.seconds;

      await react(sock, msg, '⬆️');
      await sock.sendMessage(jid, payload, { quoted: msg });
      await react(sock, msg, '✅');
      return true;
    } catch (err) {
      await react(sock, msg, '❌');
      const rawErr = String(err.stderr || err.message || err);
      console.error('Audio download failed:', rawErr);
      const lines = rawErr.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const warnLine = lines.find(l => l.startsWith('WARNING:'));
      const errLine = lines.find(l => l.startsWith('ERROR:')) || lines[0] || '';
      const shortReason = [warnLine, errLine].filter(Boolean).join('\n').slice(0, 350);
      const fallbackMsg = shortReason
        ? `Could not download audio.\nReason: ${shortReason}`
        : 'Could not download audio. The track may be over 25 MB or unavailable.';
      return offerLinks(isUrl ? '' : displayName, reply, fallbackMsg);
    } finally {
      if (dl?.tempDir) {
        await rm(dl.tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function onlineRequest(sock, msg, command, input, reply) {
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
      return offerLinks(requestedTitle, reply, reason);
    }
    await react(sock, msg, '⬆️');
    await sock.sendMessage(jid, content, { quoted: msg });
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

  return async function handleSong(sock, msg) {
    const key = msg?.key;
    const jid = key?.remoteJid;
    if (!jid || !key.id || key.fromMe) return false;
    const group = jid.endsWith('@g.us');
    if (!group && !/^\d+(?::\d+)?@(?:s\.whatsapp\.net|lid)$/.test(jid)) return false;
    const body = unwrap(msg.message);
    const text = body.conversation || body.extendedTextMessage?.text || body.documentMessage?.caption || '';
    const match = /^\.(play|songs|save|search|listen|import)(?:\s+([\s\S]*))?$/i.exec(text.trim());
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
    const filename = body.documentMessage?.fileName;
    const importing = !match && upload && importSession?.jid === jid &&
      importSession.until > Date.now() && !text.trim() && typeof filename === 'string' && /\.mp3$/i.test(filename);
    if (!match && !importing) return false;
    const command = importing ? 'save' : match[1].toLowerCase();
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

    // Handle YouTube URLs for .play and .listen
    if ((command === 'play' || command === 'listen') && /^https?:/i.test(input)) {
      const id = input.length <= 2048 && videoId(input);
      if (!id) return reply('Use a song title or a valid HTTPS YouTube video link.');
      if (command === 'play') {
        try {
          const tagged = (await catalog()).filter(t => t.title.endsWith('[' + id + ']') || t.title === id);
          if (tagged.length > 1) return reply('Multiple saved tracks use this video ID. Send the full song name.');
          if (tagged.length === 1) {
            const check = await inspectMp3(tagged[0].path);
            if (check.error) return reply(check.error);
            await react(sock, msg, '⬆️');
            await sock.sendMessage(jid, { audio: { url: tagged[0].path }, mimetype: 'audio/mpeg', ptt: false, seconds: check.seconds }, { quoted: msg });
            await react(sock, msg, '✅');
            return true;
          }
        } catch {
          await react(sock, msg, '❌');
          return reply('Could not send the matching MP3. Check the connection and file.');
        }

        if (useRapidApi || ytdlpDownload) {
          return sendRemoteAudio(sock, msg, jid, watchPage(id), id, true, reply);
        }
      }
      if (!listen) return reply('There is no saved file for that video ID. Listening links are switched off.');
      return reply('Open on YouTube\n' + watchPage(id));
    }

    if (input.length > 255 || /[\\/]/.test(input)) return reply('Use just the song title, without a link or folder name.');

    if (command === 'listen') {
      if (!listen) return reply('Listening links are switched off.');
      if (!normalize(input)) return reply('Try .listen OM Special Duty');
      return offerLinks(input, reply, '');
    }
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
        if (!normalize(title) || title.startsWith('.') || title.endsWith('.') || /^#\d+$/.test(title) || /[<>:"|?*\x00-\x1f\x7f]/.test(title)
            || Buffer.byteLength(title) > 220) return reply('Use a short title, for example .save My Song');
        if (tracks.some(t => t.id === normalize(title) || compact(t.id) === compact(title))) return reply('That name is taken. Choose a different title.');
        await mkdir(uploadDir, { recursive: true, mode: 0o700 });
        const result = await storeUpload(source, title, uploadDir, download);
        return reply(importing && result.startsWith('Saved.') ? 'Saved · ' + title : result);
      }

      const found = input ? queryMatches(tracks, input) : tracks;

      // When .play <song name> has no local match, download & send audio via RapidAPI or yt-dlp
      if (command === 'play' && !found.length) {
        if (useRapidApi || ytdlpDownload) {
          return await sendRemoteAudio(sock, msg, jid, input, input, false, reply);
        }
        if (online) return await onlineRequest(sock, msg, command, input, reply);
      }

      if (!tracks.length) return reply(group ? 'No MP3s saved yet. Add one in our private chat.' : SAVE_HELP);
      if (!found.length) return reply('No matching MP3. Use .songs in our private chat to check the saved names.');
      if (command === 'songs') return reply('Saved MP3s\n' + showTracks(found) + '\n\nSend .play followed by a title.');
      if (found.length > 1) return reply('More than one match. Send .play with the full title.\n' + showTracks(found));

      const track = found[0];
      const check = await inspectMp3(track.path);
      if (check.error) return reply(check.error);
      await react(sock, msg, '⬆️');
      await sock.sendMessage(jid, {
        audio: { url: track.path },
        mimetype: 'audio/mpeg',
        seconds: check.seconds,
        ptt: false
      }, { quoted: msg });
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
