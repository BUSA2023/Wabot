// The only public search source is Wikimedia Commons. No chat-supplied URLs are fetched.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const API = 'https://commons.wikimedia.org/w/api.php';
const AGENT = 'WA-Radio-Play/2.0 (Commons MP3 lookup; Node.js)';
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

async function fetchBytes(fetchImpl, url, audio) {
  const cap = audio ? MAX_BYTES : MAX_JSON;
  const res = await fetchImpl(url, {
    redirect: 'error', signal: AbortSignal.timeout(audio ? 35000 : 14000),
    headers: { 'User-Agent': AGENT, Accept: audio ? 'audio/mpeg' : 'application/json' }
  });
  const fail = async message => {
    await res.body?.cancel().catch(() => {});
    throw new CatalogError(message);
  };
  if (res.status === 429) return fail('The catalog is rate-limiting requests. Please try again later.');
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
  if (!total || (!res.headers.has('content-encoding') && declared && declared !== total)) {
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

export function createCommons(fetchImpl = globalThis.fetch) {
  const approved = new WeakSet();
  async function search(query) {
    const q = normalize(query);
    if (q.length < 2 || q.length > 120) throw new CatalogError('Use a title with 2–120 characters.');
    const url = new URL(API);
    url.search = new URLSearchParams({
      action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrnamespace: '6',
      gsrsearch: 'filetype:audio intitle:"' + q + '" incategory:"CC-Zero" -intitle:"LL-Q"',
      gsrlimit: '20', prop: 'imageinfo|videoinfo', iiprop: 'url|extmetadata',
      iiextmetadatafilter: 'License|LicenseShortName|LicenseUrl', viprop: 'derivatives|size'
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const data = JSON.parse((await fetchBytes(fetchImpl, url.href, false)).toString('utf8'));
      if (data.error?.code === 'cirrussearch-too-busy-error' && !attempt) {
        await delay(1200);
        continue;
      }
      if (data.error) throw new CatalogError('The catalog is busy. Try again in a moment.');
      const tracks = (data.query?.pages ?? []).map(p => candidate(p, q)).filter(Boolean)
        .sort((a,b) => a.rank - b.rank || a.index - b.index).slice(0,5);
      for (const track of tracks) approved.add(Object.freeze(track));
      return tracks;
    }
  }
  async function temporaryMp3(track, inspect) {
    if (!approved.has(track)) throw new CatalogError('Search for this song again.');
    const bytes = await fetchBytes(fetchImpl, track.url, true);
    const dir = await mkdtemp(join(tmpdir(), 'wa-commons-'));
    try {
      const path = join(dir, 'track.mp3');
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      const result = await inspect(path);
      if (result.error || Math.abs(result.seconds - track.duration) > Math.max(3, track.duration * 0.05)) {
        throw new CatalogError('The online MP3 did not pass the audio check. Try another result with .search.');
      }
      return { audio: bytes, mimetype: 'audio/mpeg', ptt: false, seconds: result.seconds };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return { search, temporaryMp3 };
}
