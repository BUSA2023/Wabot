// URL validation and flat search metadata only. Never open a video or fetch a stream.
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import ytdl from 'ytdl-core';
import {normalize} from './commons.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./.yt-meta/yt_dlp/__main__.py',import.meta.url));
const validId = id => typeof id==='string' && /^[A-Za-z0-9_-]{11}$/.test(id) && ytdl.validateID(id);

export function videoId(input) {
  try {
    const url = new URL(input);
    if (url.protocol!=='https:' || url.port || url.username || url.password || /\s/.test(input)) return;
    if (!['youtu.be','youtube.com','www.youtube.com','m.youtube.com','music.youtube.com'].includes(url.hostname)) return;
    const path = url.pathname.split('/');
    const source = url.hostname==='youtu.be' ? path[1] :
      url.pathname==='/watch' ? url.searchParams.get('v') :
      ['shorts','v','embed'].includes(path[1]) ? path[2] : null;
    if (!validId(source)) return;
    if (source===ytdl.getURLVideoID(url.href)) return source;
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
    const base=fold(row.title.split('|')[0].replace(/\s*[\[(]from\s+.+[\])]\s*$/i,''));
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

export function createVideoSearch(enabled=true) {
  // Fixed argument list and no shell. The query is a plain title, never a user-supplied URL.
  if (!enabled || !existsSync(cli)) return async () => undefined;
  const cache=new Map();
  const ongoing=new Map();
  let pause=0;
  let last=0;
  async function lookup(q,artist) {
    if (Date.now()<pause || Date.now()-last<2000) return;
    last=Date.now();
    const term=(q+' '+normalize(artist)+' official audio').trim().slice(0,240);
    const args=['-I',cli,'--ignore-config','--no-plugin-dirs','--no-cache-dir',
      '--no-remote-components','--compat-options','no-certifi',
      '--simulate','--skip-download','--flat-playlist','--no-warnings','--quiet',
      '--socket-timeout','10','--retries','0','--extractor-retries','0',
      '--print','%(.{id,title,channel})j','--','ytsearch5:'+term];
    const env={};
    for (const name of ['PATH','LANG','SYSTEMROOT','TEMP','TMP','TMPDIR','SSL_CERT_FILE','SSL_CERT_DIR',
      'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy']) {
      if (process.env[name]) env[name]=process.env[name];
    }
    try {
      const {stdout}=await run(process.platform==='win32'?'python':'python3',args,
        {env,timeout:18000,maxBuffer:128*1024,shell:false,windowsHide:true,encoding:'utf8'});
      const rows=stdout.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
      const result=bestVideo(rows,q,artist);
      cache.set(q,{result,until:Date.now()+(result?3600000:300000)});
      if(cache.size>128) cache.delete(cache.keys().next().value);
      return result;
    } catch {
      pause=Date.now()+60000;
      return undefined;
    }
  }
  return async (title,artist='')=>{
    const q=normalize(title);
    if (!q) return;
    const hit=cache.get(q);
    if(hit && hit.until>Date.now()) return hit.result;
    if(!ongoing.has(q)) ongoing.set(q,lookup(q,artist).finally(()=>ongoing.delete(q)));
    return ongoing.get(q);
  };
}
