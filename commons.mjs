// Search Commons and a fixed list of CC0 recordings. No chat-supplied URLs are fetched.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const API = 'https://commons.wikimedia.org/w/api.php';
const MAX_JSON = 768 * 1024;
export const MAX_BYTES = 16 * 1024 * 1024;

export function normalize(value) {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\.mp3$/i, '')
    .replace(/[\u200b-\u200d\ufeff]/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}

class CatalogError extends Error {
  constructor(message) { super(message); this.name = 'CatalogError'; }
}

export function catalogMessage(error) {
  return error instanceof CatalogError ? error.message :
    'The online catalog could not be reached. Try again later or use a saved MP3.';
}

const MIB = 1024 * 1024;
const MINUTE = 60000;
const DAY = 1440 * MINUTE;
const ARCHIVE = 'abook-music-freepd-cc0';
const DEFAULT_CONTACT = 'https://github.com/BUSA2023/Wabot';
const contact = process.env.WIKIMEDIA_CONTACT?.trim() || DEFAULT_CONTACT;
const AGENT = 'WA-Radio-Play/2.1 (' +
  (/^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._~/-]*)?$/.test(contact) ? contact : DEFAULT_CONTACT) +
  ') Node.js/' + process.versions.node;

function retryDelay(value, now, strikes) {
  const raw = value?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isSafeInteger(seconds) && seconds <= 8640000000) return Math.max(1000, seconds * 1000);
  }
  if (raw && !/^\d+$/.test(raw)) {
    const when = Date.parse(raw);
    if (Number.isFinite(when) && when > now) return when - now;
  }
  return Math.min(15 * MINUTE, 30000 * (2 ** Math.min(strikes,5)));
}

function blocked(scope, until, time, busy=false) {
  const seconds = Math.max(1, Math.ceil((until - time) / 1000));
  const wait = seconds === 1 ? '1 second' : seconds < 120 ? seconds + ' seconds' : Math.ceil(seconds / 60) + ' minutes';
  const tip = scope.startsWith('Wikimedia') ? ' Try .search freepd for another catalog, or .songs privately.' : ' Saved MP3s still work.';
  const message = busy ? ' is busy.' : ' is rate-limiting requests.';
  return new CatalogError(scope + message + ' Try again in ' + wait + '.' + tip);
}

// One request at a time per provider. Share cooldown across all chats, without retrying WhatsApp sends.
function requestQueue(fetchImpl, provider, now, sleep) {
  let until = 0;
  let strikes = 0;
  let reason;
  let busy = false;
  let pending = Promise.resolve();
  function pause(res, scope, overloaded = false) {
    busy = overloaded;
    const ms = retryDelay(res.headers.get('retry-after'), now(), strikes++);
    until = now() + ms;
    reason = scope;
    return ms;
  }
  async function request(url, audio, expected) {
    if (now() < until) throw blocked(reason, until, now(), busy);
    const scope = provider + (audio ? ' download' : ' search');
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await requestOnce(fetchImpl, url, audio, expected);
      if (res.status === 429 || res.status === 503) {
        const ms = pause(res, scope, res.status === 503);
        await res.body?.cancel().catch(() => {});
        if (!attempt && ms <= 6000) {
          await sleep(ms + 50);
          if (now() >= until) continue;
        }
        throw blocked(reason, until, now(), busy);
      }
      const data = await readBytes(res, audio, expected);
      if (!audio) {
        const decoded = JSON.parse(data.toString('utf8'));
        if (['ratelimited','maxlag','cirrussearch-too-busy-error'].includes(decoded?.error?.code)) {
          pause(res, scope, decoded.error.code !== 'ratelimited');
          throw blocked(scope, until, now(), busy);
        }
        if (decoded.error) throw new CatalogError('The catalog could not complete the search. Try a shorter title.');
        strikes = 0;
        return decoded;
      }
      strikes = 0;
      return data;
    }
  }
  return (...args) => {
    const result = pending.then(() => request(...args));
    pending = result.catch(() => {});
    return result;
  };
}

async function requestOnce(fetchImpl, url, audio, source) {
  const opts = {
    redirect: source ? 'manual' : 'error',
    signal: AbortSignal.timeout(audio ? 35000 : 14000),
    headers: { 'User-Agent': AGENT, Accept: audio ? 'audio/mpeg' : 'application/json' }
  };
  // For the fixed FreePD collection, only accept redirects to the same item on an Archive.org storage host.
  for (let hop=0; hop<4; hop++) {
    const res = await fetchImpl(url, opts);
    if (!source || ![301,302,303,307,308].includes(res.status)) return res;
    await res.body?.cancel().catch(() => {});
    const to = new URL(res.headers.get('location') || '', url);
    if (to.protocol !== 'https:' || to.username || to.password || to.port ||
        !(to.hostname === 'archive.org' || to.hostname.endsWith('.archive.org')) ||
        !to.pathname.endsWith('/' + ARCHIVE + '/' + source.file)) {
      throw new CatalogError('The backup source could not confirm the file location.');
    }
    url = to.href;
  }
  throw new CatalogError('The backup source is unavailable. Try again later.');
}


async function readBytes(res, audio, expected) {
  const cap = audio ? MAX_BYTES : MAX_JSON;
  const fail = async message => {
    await res.body?.cancel().catch(() => {});
    throw new CatalogError(message);
  };

  if (res.status !== 200 || !res.body) return fail(audio ?
    'This MP3 is unavailable. Try another title with .search.' : 'The catalog is unavailable. Please try again later.');
  const type = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
  if (audio ? !['audio/mpeg','audio/mp3'].includes(type) : type !== 'application/json') {
    return fail('The catalog returned an unexpected file format.');
  }
  const declared = Number(res.headers.get('content-length'));
  const sizeError = audio ? 'This recording exceeds 16 MiB. Try a shorter track.' : 'The search response was too large.';
  if (declared > cap) return fail(sizeError);
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > cap) throw new CatalogError(sizeError);
    chunks.push(chunk);
  }
  if (!total || (expected && total !== expected.size) || (!res.headers.has('content-encoding') && declared && declared !== total)) {
    throw new CatalogError('Incomplete download. Please retry the request.');
  }
  return Buffer.concat(chunks, total);
}

// Check both machine-readable license and linked deed. Use only audio files on the fixed upload host.
function candidate(page, q) {
  if (page?.ns !== 6 || !Number.isSafeInteger(page.pageid) || typeof page.title !== 'string') return;
  const image = page.imageinfo?.[0];
  const license = image?.extmetadata;
  if (license?.License?.value !== 'cc0' || license?.LicenseShortName?.value !== 'CC0' ||
    !/^https?:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/(?:deed(?:\.[a-z-]+)?)?$/i.test(license?.LicenseUrl?.value ?? '')) return;
  const file = page.title.replace(/^File:/i, '');
  if (!/\.(?:ogg|oga|mp3|wav|flac|midi?|m4a)$/i.test(file) || /^(?:LL-Q\d+|Lingua Libre)/i.test(file)) return;
  const title = file.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,'').trim();
  const id = normalize(title);
  if (!(' ' + id + ' ').includes(' ' + q + ' ')) return;
  const info = page.videoinfo?.[0];
  const duration = Number(info?.duration);
  if (!Number.isFinite(duration) || duration < 10) return;
  const original = /\.mp3$/i.test(file);
  const derivative = info?.derivatives?.find(d => d.transcodekey === 'mp3' && d.type === 'audio/mpeg');
  if (!original && !derivative) return;
  const size = original ? Number(info.size) : Number(derivative.bandwidth) * duration / 8;
  if (size > MAX_BYTES) return;
  let url;
  try {
    url = new URL(original ? image.url : derivative.src);
    if (url.origin !== 'https://upload.wikimedia.org' || url.username || url.password ||
        !url.pathname.startsWith('/wikipedia/commons/') || !/\.mp3$/i.test(url.pathname)) return;
    // The file in the URL must match the licensed page, including for generated MP3s.
    const name = decodeURIComponent(url.pathname.split('/').pop()).replace(/_/g, ' ').normalize('NFC');
    const expected = (file + (original ? '' : '.mp3')).replace(/_/g, ' ').normalize('NFC');
    if (name !== expected) return;
    url.search = '';
    url.hash = '';
  } catch { return; }
  const rank = id === q ? 0 : id.startsWith(q + ' ') ? 1 : 2;
  return { title, duration: Math.round(duration), url: url.href, rank, index: page.index ?? 100, pageid: page.pageid };
}

// Catalog metadata comes from https://archive.org/metadata/abook-music-freepd-cc0.
// Both collection and file metadata declare CC0 1.0. Only original MP3s under 16 MiB are listed.
// [title, fixed filename identifier, bytes, duration in seconds]
const backup = [
  ["Connecting Rainbows", "022f650aa6e024e3", 4646578, 116],
  ["Stereotype News", "07e974381e5a302b", 2629082, 66],
  ["Parhelion", "16ef66f2a6022fa3", 6580797, 162],
  ["Midnight in the Green House", "1b57ce07070d4cc3", 8486578, 212],
  ["Blood Eagle", "1e031fda9f2285ff", 9283091, 228],
  ["Hillbilly Swing", "1f914c628c3e4e32", 6824174, 167],
  ["Witch Waltz", "210f15f47cec0567", 7429258, 186],
  ["Bar Brawl", "312f960df7889d97", 2454107, 123],
  ["River Meditation", "37b780249f2e17fd", 2677213, 167],
  ["Neptunian Princess", "389d00048e36ee01", 2511236, 125],
  ["Nomadic Sunset", "47bdc9bfa18c38d9", 6012644, 191],
  ["I Guess What I'm Trying to Say", "4c0a755ad2b33292", 3058448, 153],
  ["Patron Saint of Heists", "4e5b94c986b600ac", 3740520, 187],
  ["Romantic Inspiration", "53b85f238b19606c", 5989355, 150],
  ["Brewing Potions", "5441791adab6c3d5", 3744828, 94],
  ["Beginning of Conflict", "5973adb56d2534d9", 3977016, 99],
  ["Big Eyes", "5acebf3d6453327c", 5963233, 149],
  ["Goldcrest", "5fe9d9da3bbf8584", 3424810, 142],
  ["Dreams of Vain", "633f13a11eb1fa3a", 3874609, 97],
  ["The Britons", "671c0f25bb37805e", 12271315, 307],
  ["Be Chillin", "6c9a5c343a351b0f", 8104261, 203],
  ["Night Vigil", "7226cd5313f15ffe", 11667276, 288],
  ["Night in the Castle", "7d92a860a3d9b2cb", 7567068, 189],
  ["Emotional Blockbuster 2", "82f6dbce0d3617c6", 5598069, 132],
  ["Inspiration", "878d4dee797d92ef", 5530068, 138],
  ["Be Jammin", "87e5472c10154fdf", 6684244, 167],
  ["Black Knight", "93b34102c76375c5", 6012552, 142],
  ["Amazing Grace", "9aea8747f4691390", 1833601, 114],
  ["Attic Secrets", "9c86cf879c4155d0", 2981663, 66],
  ["Joey's Song", "9f6ce7e72ac91f89", 8285229, 207],
  ["Drop Point", "a0f26458dfa37a15", 3685788, 184],
  ["Celebration", "ac97bd9918f6cb79", 5210589, 143],
  ["Painting Room", "b01e7b753e35c9b5", 3395954, 106],
  ["Pina Colada", "b71090110a54aaff", 6718912, 164],
  ["Monsters in Hotel", "bc87544db87dd6d7", 5027004, 126],
  ["Murder On The Bayou", "bf0fa4b5c4312f51", 2566917, 128],
  ["Inventing Flight", "bf421296305f76bc", 2840034, 142],
  ["Still Pickin", "c0a904fe10066fce", 12041331, 298],
  ["Energizing", "c37643abec093971", 3040798, 133],
  ["A Waltz For Naseem", "c4169e8779da24e2", 3472611, 217],
  ["Holiday Weasel", "c52c33c1edb41ed5", 3534858, 85],
  ["Desert Fox", "d8517372720a23ba", 5328980, 133],
  ["Stunted Adventure", "db629800089a7ac4", 1404835, 70],
  ["Meditating Beat", "dd8e6e76e21357b2", 6291368, 157],
  ["Asking Questions", "ea63b2b9d237b670", 4172397, 104],
  ["Hidden Truth", "ef37130a6cfa7fd7", 3954019, 99],
  ["Desert Conflict", "f1bb383531d64d26", 6388506, 160],
  ["Del Rio Bravo", "f2a2d3736808e32e", 8297535, 204],
  ["Magic in the Garden", "f8d2f58ccd612edf", 5590327, 140]
].map(([title,id,size,duration], index) => {
  const file = 'fpd-' + id + '.mp3';
  return Object.freeze({title, file, size, duration, index, provider:'FreePD',
    url:'https://archive.org/download/' + ARCHIVE + '/' + file});
});

function matches(tracks,q) {
  const rank = t => normalize(t.title) === q ? 0 : normalize(t.title).startsWith(q+' ') ? 1 : 2;
  return tracks.filter(t => (' '+normalize(t.title)+' ').includes(' '+q+' '))
    .sort((a,b) => rank(a)-rank(b) || a.index-b.index);
}

function merge(...lists) {
  const unique = new Map();
  for (const t of lists.flat()) if (!unique.has(t.url)) unique.set(t.url,t);
  return [...unique.values()].slice(0,5);
}

function once(map, id, task) {
  if (map.has(id)) return map.get(id);
  const pending = Promise.resolve().then(task).finally(() => map.delete(id));
  map.set(id, pending);
  return pending;
}

export function createCommons(fetchImpl = globalThis.fetch, {now = Date.now, sleep = delay} = {}) {
  const approved = new WeakSet(backup);
  const wikimedia = requestQueue(fetchImpl, 'Wikimedia', now, sleep);
  const archive = requestQueue(fetchImpl, 'Internet Archive', now, sleep);
  const queries = new Map(), music = new Map();
  const searches = new Map(), downloads = new Map();
  let held = 0;
  function remove(url) {
    held -= music.get(url).bytes.length;
    music.delete(url);
  }
  function prune() {
    for (const [url, row] of music) if (row.expires <= now()) remove(url);
    for (const [q, row] of queries) if (row.expires <= now()) queries.delete(q);
  }
  function cachedTracks() {
    return [...music.values()].reverse().map(row=>row.track);
  }

  async function search(query) {
    const q = normalize(query);
    if (q.length < 2 || q.length > 120) throw new CatalogError('Use a title with 2–120 characters.');
    prune();
    if (q === 'cached') return cachedTracks().slice(0,5);
    const browse = /^freepd(?: (\d+))?$/.exec(q);
    if (browse) {
      const page = Number(browse[1] || '1');
      if (page < 1 || page > Math.ceil(backup.length/5)) throw new CatalogError('Choose a FreePD page from 1 to 10, for example .search freepd 2');
      return backup.slice((page-1)*5,page*5);
    }
    const cached = matches(cachedTracks(), q);
    const fallback = matches(backup, q);
    const exact = [...cached,...fallback].find(t=>normalize(t.title)===q);
    if (exact) return merge([exact],cached,fallback);
    if (queries.has(q)) {
      const prior = queries.get(q).tracks;
      return merge(prior,cached,fallback);
    }
    return once(searches, q, async () => {
      const url = new URL(API);
      url.search = new URLSearchParams({
        action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrnamespace: '6',
        gsrsearch: 'filetype:audio intitle:"' + q + '" incategory:"CC-Zero" -intitle:"LL-Q"',
        gsrlimit: '20', prop: 'imageinfo|videoinfo', iiprop: 'url|extmetadata',
        iiextmetadatafilter: 'License|LicenseShortName|LicenseUrl', viprop: 'derivatives|size'
      });
      let data;
      try {
        data = await wikimedia(url.href, false);
      } catch (err) {
        if (cached.length || fallback.length) return merge(cached,fallback);
        throw err;
      }
      const tracks = (data.query?.pages ?? []).map(p=>candidate(p,q)).filter(Boolean)
        .sort((a,b)=>a.rank-b.rank || a.index-b.index).slice(0,5);
      for (const track of tracks) approved.add(Object.freeze(track));
      queries.set(q, { tracks, expires:now() + (tracks.length ? 30 : 2) * MINUTE });
      if (queries.size > 128) queries.delete(queries.keys().next().value);
      return merge(tracks,cached,fallback);
    });
  }

  async function checkedAudio(track, inspect) {
    const bytes = track.provider === 'FreePD' ? await archive(track.url, true, track) : await wikimedia(track.url, true);
    const dir = await mkdtemp(join(tmpdir(), 'wa-commons-'));
    try {
      const path = join(dir, 'track.mp3');
      await writeFile(path, bytes, { flag:'wx', mode:0o600 });
      const result = await inspect(path);
      if (result.error || !Number.isFinite(result.seconds) ||
          Math.abs(result.seconds-track.duration)>Math.max(3, track.duration*0.05)) {
        throw new CatalogError('The online MP3 did not pass the audio check. Try another result with .search.');
      }
      const row = { track, bytes, seconds:result.seconds, expires:now()+DAY };
      prune();
      while (music.size && (held + bytes.length > 32*MIB || music.size >= 64)) {
        remove(music.keys().next().value);
      }
      music.set(track.url,row);
      held += bytes.length;
      return row;
    } finally {
      await rm(dir,{recursive:true,force:true});
    }
  }
  async function temporaryMp3(track, inspect) {
    if (!approved.has(track)) throw new CatalogError('Search for this song again.');
    prune();
    let row = music.get(track.url);
    if (row) {
      music.delete(track.url);
      music.set(track.url,row);
    } else {
      row = await once(downloads,track.url,()=>checkedAudio(track,inspect));
    }
    // The sender gets an independent buffer, never the private cache object.
    return {audio:Buffer.from(row.bytes),mimetype:'audio/mpeg',ptt:false,seconds:row.seconds};
  }
  return { search, temporaryMp3 };
}
