// Wabot · Official YouTube Data API v3 for public video metadata.
import {normalize} from './commons.mjs';

const validId = id => typeof id==='string' && /^[A-Za-z0-9_-]{11}$/.test(id);

export function videoId(input) {
  try {
    const url = new URL(input);
    if (url.protocol!=='https:' || url.port || url.username || url.password || /\s/.test(input)) return;
    if (!['youtu.be','youtube.com','www.youtube.com','m.youtube.com','music.youtube.com'].includes(url.hostname)) return;
    if (!/^\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname) && !/^\/(?:shorts|v|embed)\/[a-zA-Z0-9_-]{11}\/?$/.test(url.pathname)) return;
    const path = url.pathname.split('/');
    const source = url.hostname==='youtu.be' ? path[1] :
      url.pathname==='/watch' ? url.searchParams.get('v') :
      ['shorts','v','embed'].includes(path[1]) ? path[2] : null;
    if (!validId(source)) return;
    return source;
  } catch { /* no ID for an unrecognized URL */ }
}

export function watchPage(id) {
  if (!validId(id)) throw new Error('Invalid YouTube ID');
  return 'https://www.youtube.com/watch?v='+id;
}

const fold = value => normalize(value).replaceAll(' ','');
export function bestVideo(rows,query,artist='') {
  const q=fold(query);
  const by=fold(artist);
  if (!q) return;
  let best=0;
  let id;
  for (const row of rows.slice(0,8)) {
    if (!validId(row?.id) || typeof row.title!=='string') continue;
    const title=normalize(row.title);
    const channel=fold(typeof row.channel==='string'?row.channel.replace(/\s*-\s*Topic$/i,''):'');
    const base=fold(row.title.replace(/&(?:quot|amp|apos|#39|#x27);/gi,' ').split('|')[0].replace(/\s*[\[(]from\s+.+[\])]\s*$/i,''));
    const requested=normalize(query);
    if (['cover','karaoke','slowed','reverb','sped up','remix','reaction','8d','edit audio','instrumental','mashup','status'].some(
      tag=>(' '+title+' ').includes(' '+tag+' ') && !(' '+requested+' ').includes(' '+tag+' '))) continue;
    const sameArtist=by && channel && (by===channel || (channel.length>5 && by.includes(channel)));
    const exact=base===q || base+channel===q || channel+base===q;
    const close=base.startsWith(q) && q.length>=6 && (sameArtist || /\bofficial (audio|video)\b/.test(title));
    if (!exact && !close) continue;
    const score=(exact?5:1)+(sameArtist?4:0)+(/\bofficial (audio|video)\b/.test(title)?2:0);
    if (score>best) {best=score; id=row.id;}
  }
  return id ? watchPage(id) : undefined;
}

export const musicSearchPage = title =>
  'https://music.youtube.com/search?' + new URLSearchParams({q:normalize(title)});

function backoff(response, now) {
  const header = response.headers.get('retry-after') || '';
  const retryAt = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  const minimum = response.status === 403 || response.status === 401 || response.status === 400
    ? 15 * 60_000 : 60_000;
  return Math.max(now + minimum, Number.isFinite(retryAt) ? retryAt : 0);
}

// This function returns a public watch URL or undefined. The caller owns the
// search-page fallback. No Google user session, cookies, media or player requests.
export function createVideoSearch(enabled=true, {
  apiKey=process.env.YOUTUBE_API_KEY,
  region=process.env.YOUTUBE_REGION || 'IN',
  fetchImpl=globalThis.fetch,
  clock=Date.now,
  warn=message=>console.warn(message)
}={}) {
  const key = String(apiKey || '').trim();
  if (!enabled) return async () => undefined;
  if (!key || /[\s\p{Cc}]/u.test(key)) {
    warn('YouTube API key missing or malformed. Using YouTube Music search links.');
    return async () => undefined;
  }

  const regionCode = /^[a-z]{2}$/i.test(region) ? region.toUpperCase() : 'IN';
  const cache = new Map();
  const running = new Map();
  let pauseUntil = 0;
  const calls = [];

  async function lookup(q, by, cacheKey) {
    const now = clock();
    while (calls.length && calls[0] <= now - 60000) calls.shift();
    if (now < pauseUntil || calls.length >= 10 || running.size >= 3) return;
    calls.push(now);
    const query = (by && !q.includes(by) ? q + ' ' + by : q).slice(0,260);
    const url = new URL('https://youtube.googleapis.com/youtube/v3/search');
    url.search = new URLSearchParams({
      part:'snippet', type:'video', maxResults:'8', order:'relevance',
      regionCode, q:query, fields:'items(id/videoId,snippet(title,channelTitle))'
    });
    try {
      const response = await fetchImpl(url.href, {
        method:'GET', signal:AbortSignal.timeout(8000), redirect:'error', credentials:'omit',
        headers:{Accept:'application/json', 'X-Goog-Api-Key':key}
      });
      if (!response.ok) {
        pauseUntil = Math.max(pauseUntil, backoff(response, clock()));
        await response.body?.cancel().catch(()=>{});
        // Do not log API response bodies, request headers, or song queries.
        warn('YouTube Data API returned HTTP ' + response.status + '. Check API enablement, key restrictions and quota. Using search links.');
        return;
      }
      const max=128*1024;
      if (!response.body || Number(response.headers.get('content-length')) > max ||
          !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel().catch(()=>{});
        throw Error('Unexpected response');
      }
      let bytes=0;
      const chunks=[];
      for await (const chunk of response.body) {
        bytes+=chunk.length;
        if (bytes>max) throw Error('Response too large');
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks,bytes).toString('utf8'));
      if (!Array.isArray(data?.items)) throw Error('Missing search data');
      const rows = data.items.slice(0,8).map(item=>({
        id:item?.id?.videoId, title:item?.snippet?.title, channel:item?.snippet?.channelTitle
      }));
      const result=bestVideo(rows,q,by);
      cache.set(cacheKey, {result, expires:clock() + (result ? 3600000 : 300000)});
      if (cache.size>128) cache.delete(cache.keys().next().value);
      return result;
    } catch {
      pauseUntil = Math.max(pauseUntil, clock()+60000);
      warn('YouTube Data API unavailable. Using search links.');
      return undefined;
    }
  }

  return async (title, artist='')=>{
    const q=normalize(title);
    const by=normalize(artist || '');
    if (!q || q.length>255) return;
    const cacheKey=JSON.stringify([q,by]);
    const cached=cache.get(cacheKey);
    if (cached && cached.expires>clock()) return cached.result;
    if (!running.has(cacheKey)) {
      running.set(cacheKey,lookup(q,by,cacheKey).finally(()=>running.delete(cacheKey)));
    }
    return running.get(cacheKey);
  };
}
