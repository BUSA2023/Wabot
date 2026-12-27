import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSongHandler } from '../play.mjs';

const owner = '15550100001';
const dm = owner + '@s.whatsapp.net';
const group = '1201111111@g.us';
const silence = await readFile(new URL('./catalog-silence.mp3', import.meta.url));
const cc = { License: {value:'cc0'}, LicenseShortName: {value:'CC0'},
  LicenseUrl: {value:'http://creativecommons.org/publicdomain/zero/1.0/deed.en'} };
const host = 'https://upload.wikimedia.org/wikipedia/commons/';
function recording(title = 'Blue Sky', index = 1, license = cc) {
  const name = title.replaceAll(' ','_') + '.wav';
  return {ns:6, title:'File:' + name, pageid: 100 + index, index,
    imageinfo:[{extmetadata: license}],
    videoinfo:[{duration:16, derivatives:[{transcodekey:'mp3',type:'audio/mpeg',bandwidth:128000,
      src:host + 'transcoded/a/ab/' + name + '/' + name + '.mp3'}]}]};
}
function audio(bytes = silence, mime = 'audio/mpeg') {
  return new Response(bytes, {headers: {'content-type':mime}});
}
async function fixture(t, pages, media = () => audio(), more = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wa-online-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const requests = [];
  const sent = [];
  let id = 0;
  const handle = createSongHandler({ownerNumber:owner, songsDir:dir, uploadDir:join(dir,'uploads'), online:true, listenLinks:true,youtubeSearch:false,
    fetchImpl: async (address, options) => {
      const url = new URL(address);
      requests.push({url, options});
      if (url.hostname === 'commons.wikimedia.org') return Array.isArray(pages)
        ? Response.json({query:{pages}}) : pages(url);
      if (url.hostname === 'upload.wikimedia.org') return media(url);
      if (url.hostname === 'itunes.apple.com') return Response.json({results:[]});
      throw new Error('unexpected network host');
    },
    ...more
  });
  const sock = {async sendMessage(jid, content, opts) { sent.push({jid,content,quoted:opts.quoted}); }};
  const send = async (text, jid=dm, from=dm) => {
    const m={key:{remoteJid:jid,id:String(++id),participant:from,fromMe:false}, message:{conversation:text}};
    await handle(sock,m);
    return m;
  };
  return {dir,requests,sent,send};
}

test('a local miss searches the title automatically, ranks exact matches first and sends the MP3 to the requesting group', async t => {
  const f=await fixture(t,[recording('Blue Sky Live',1),recording('Blue Sky',2)]);
  const msg=await f.send('.play Blue Sky',group);
  assert.equal(f.requests.length,2);
  const api=f.requests[0].url;
  assert.match(api.searchParams.get('gsrsearch'), /intitle:"blue sky"/);
  assert.match(api.searchParams.get('gsrsearch'), /CC-Zero/);
  assert.ok(!api.href.includes(owner) && !api.href.includes(group));
  assert.ok(f.requests.every(r=>r.options.redirect==='error' && r.options.signal));
  assert.ok(f.requests[1].url.pathname.endsWith('/Blue_Sky.wav.mp3'));
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].jid,group);
  assert.equal(f.sent[0].quoted,msg);
  assert.equal(f.sent[0].content.ptt,false);
  assert.equal(f.sent[0].content.mimetype,'audio/mpeg');
  assert.equal(f.sent[0].content.seconds,16);
  assert.deepEqual(f.sent[0].content.audio,silence);
});

test('named original MP3 files and Malayalam titles are supported', async t=>{
  const track=recording('മഴ പാട്ട്');
  track.title='File:മഴ പാട്ട്.mp3';
  track.imageinfo[0].url=host+'a/ab/'+encodeURIComponent('മഴ_പാട്ട്.mp3')+'?utm_source=example';
  track.videoinfo[0].derivatives=[];
  const f=await fixture(t,[track]);
  await f.send('.play മഴ പാട്ട്');
  assert.equal(f.requests.length,2);
  assert.equal(f.requests[1].url.search,'');
  assert.equal(f.sent[0].jid,dm);
  assert.deepEqual(f.sent[0].content.audio,silence);
});

test('local, unauthorized and URL requests never trigger a web lookup',async t=>{
  const f=await fixture(t,[recording()]);
  await writeFile(join(f.dir,'Blue Sky.mp3'),silence);
  await f.send('.play Blue Sky');
  await f.send('.play music',group,'15550333333@s.whatsapp.net');
  await f.send('.search music','15550333333@s.whatsapp.net');
  await f.send('.play https://example.org/file.mp3');
  await f.send('.songs sky');
  assert.equal(f.requests.length,0);
  assert.equal(f.sent.length,3);
  assert.equal(f.sent[0].content.audio.url,join(f.dir,'Blue Sky.mp3'));
});

test('only verified CC0 tracks with matching filenames on the fixed media host are considered',async t=>{
  const badUrl=recording();
  badUrl.videoinfo[0].derivatives[0].src='https://example.org/wikipedia/commons/a/Blue_Sky.wav.mp3';
  const wrong=recording();
  wrong.videoinfo[0].derivatives[0].src=host+'a/Other.wav.mp3';
  const huge=recording();
  huge.videoinfo[0].duration=3000;
  const f=await fixture(t,[badUrl,wrong,huge,recording('Skyline'),recording('Blue Sky',2,{}),
    recording('Blue Sky',3,{...cc,License:{value:'cc-by'}}),
    recording('Blue Sky',4,{...cc,LicenseUrl:{value:'https://example.org/cc0'}})]);
  await f.send('.play blue sky');
  assert.deepEqual(f.requests.map(r=>r.url.hostname),['commons.wikimedia.org','itunes.apple.com']);
  assert.equal(f.sent[0].content.audio,undefined);
  assert.match(f.sent[0].content.text,/Search YouTube Music/);
});

test('numbered choices stay in their originating chat and search makes no audio download',async t=>{
  const f=await fixture(t,[recording('Blue Sky'),recording('Blue Sea',2)]);
  await f.send('.search blue',group);
  assert.match(f.sent[0].content.text,/2. Blue Sea/);
  await f.send('.play #2',dm);
  assert.match(f.sent[1].content.text,/in this chat/);
  await f.send('.play #6',group);
  assert.equal(f.requests.length,1);
  await f.send('.play #2',group);
  assert.equal(f.requests.length,2);
  assert.ok(f.requests[1].url.pathname.includes('Blue_Sea'));
  assert.equal(f.sent[3].jid,group);
  assert.deepEqual(f.sent[3].content.audio,silence);
});

test('invalid content, redirect responses, bad lengths and broken audio never reach WhatsApp as audio',async t=>{
  const invalid=[
    ()=>audio(silence,'text/html'),()=>audio(Buffer.from('broken')),
    ()=>new Response('bad',{status:302,headers:{location:'https://example.org'}}),
    ()=>new Response('bad',{headers:{'content-type':'audio/mpeg','content-length':'19000000'}}),
    ()=>new Response('bad',{headers:{'content-type':'audio/mpeg','content-length':'333'}}),
    ()=>audio(Buffer.alloc(16*1024*1024+1))
  ];
  for (const bad of invalid) {
    const f=await fixture(t,[recording()],bad);
    await f.send('.play Blue Sky');
    assert.equal(f.sent.length,1);
    assert.ok(f.sent[0].content.text);
    assert.equal(f.sent[0].content.audio,undefined);
    assert.deepEqual(f.requests.map(r=>r.url.hostname),['commons.wikimedia.org','upload.wikimedia.org','itunes.apple.com']);
    assert.match(f.sent[0].content.text,/Search YouTube Music/);
  }
});

test('no results, rate limits, disabled online lookup and network errors get clear replies',async t=>{
  for (const [res,re] of [
    [()=>Response.json({batchcomplete:true}),/For an MP3 reply/],
    [()=>new Response('',{status:429}),/rate-limiting/],
    [()=>{throw new Error('network failure')},/could not be reached/]
  ]) {
    const f=await fixture(t,res);
    await f.send('.play Blue Sky');
    assert.match(f.sent[0].content.text,re);
    assert.deepEqual(f.requests.map(r=>r.url.hostname),['commons.wikimedia.org','itunes.apple.com']);
    assert.match(f.sent[0].content.text,/Search YouTube Music/);
  }
  const disabled=await fixture(t,[],undefined,{online:false});
  await disabled.send('.play Blue Sky');
  await disabled.send('.search Blue Sky');
  assert.equal(disabled.requests.length,0);
  assert.match(disabled.sent[1].content.text,/disabled/);
});

test('file mode sends a named MP3 document to the originating chat, including numbered results',async t=>{
  const f=await fixture(t,[recording('Blue Sky')],undefined,{playAsFile:true});
  const msg=await f.send('.PLAY Blue Sky',group);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].jid,group);
  assert.equal(f.sent[0].quoted,msg);
  assert.deepEqual(f.sent[0].content,{document:silence,mimetype:'audio/mpeg',fileName:'Blue Sky.mp3'});
  await f.send('.search Blue Sky',group);
  await f.send('.mp3 #1',dm);
  assert.equal(f.sent.at(-1).content.document,undefined);
  await f.send('.mp3 #1',group);
  assert.equal(f.sent.at(-1).jid,group);
  assert.deepEqual(f.sent.at(-1).content.document,silence);
});

test('file mode prioritizes owner files, keeps them in the original chat and rejects other senders',async t=>{
  const f=await fixture(t,[],undefined,{playAsFile:true});
  const file='P.M Rain.mp3';
  await writeFile(join(f.dir,file),silence);
  await f.send('.play PM Rain',dm);
  await f.send('.mp3 PM Rain',group,'15550333333@s.whatsapp.net');
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].jid,dm);
  assert.deepEqual(f.sent[0].content,{document:{url:join(f.dir,file)},mimetype:'audio/mpeg',fileName:file});
  assert.equal(f.requests.length,0);
});

test('missing files in document mode never fall back to streaming downloads or links',async t=>{
  const f=await fixture(t,[recording('Blue Sky',1,{})],undefined,{playAsFile:true});
  await f.send('.play Blue Sky');
  await f.send('.mp3 https://www.youtube.com/watch?v=AbCdefGh123');
  assert.deepEqual(f.requests.map(r=>r.url.hostname),['commons.wikimedia.org']);
  assert.equal(f.sent.length,2);
  for (const {content} of f.sent) {
    assert.match(content.text,/No saved/);
    assert.doesNotMatch(content.text,/https?:/);
    assert.equal(content.document,undefined);
  }
});
