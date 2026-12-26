import {test} from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateWAMessageContent } from 'baileys';
import { createSongHandler } from '../play.mjs';

const ownerNumber='15550100001';
const owner=ownerNumber+'@s.whatsapp.net', group='120000000000001@g.us';
const stranger='15550109999@s.whatsapp.net';
const testAudio=await readFile(new URL('./silence.mp3',import.meta.url));
const meta={
  kind:'song',artistName:'Sai Abhyankkar',trackName:'O.M Special Duty',
  trackId:23,trackViewUrl:'https://music.apple.com/in/album/o-m-special-duty/22?i=23&uo=4',
  previewUrl:'https://invalid.example/preview.mp3',artworkUrl100:'https://invalid.example/image.jpg'
};
async function fixture(t,lookup=()=>Response.json({results:[meta]}),config={}) {
  const root=await mkdtemp(join(tmpdir(),'wa-library-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const requests=[], sent=[], downloads=[];
  let serial=0;
  const handle=createSongHandler({ownerNumber,online:true,listenLinks:true,youtubeSearch:false,
    songsDir:root,uploadDir:root,
    fetchImpl:async (value,opts)=>{
      const url=new URL(value);
      requests.push({url,opts});
      if(url.hostname==='commons.wikimedia.org') return Response.json({batchcomplete:true});
      if(url.hostname==='itunes.apple.com') return lookup(url);
      throw new Error('Unexpected URL');
    },
    download:async m=>{downloads.push(m);return Readable.from([testAudio])},...config});
  const sock={async sendMessage(jid,content,options){sent.push({jid,content,options})}};
  const send=(content,jid=owner,from=owner)=>handle(sock,{
    key:{remoteJid:jid,participant:from,id:String(++serial),fromMe:false},
    message:typeof content==='string'?{conversation:content}:content
  });
  const file=(name,caption='')=>({documentMessage:{fileName:name,fileLength:testAudio.length,caption,mimetype:'audio/mpeg'}});
  return {send,file,requests,sent,downloads,root};
}
test('a missing MP3 gets a direct India store link and YouTube Music search, without media or previews', async t=>{
  const f=await fixture(t);
  await f.send('.PLAY OM SPECIAL DUTY',group);
  assert.equal(f.sent.length,1);
  const {content,jid,options}=f.sent[0];
  assert.equal(jid,group);
  assert.equal(options.quoted.key.remoteJid,group);
  assert.match(content.text,/O\.M Special Duty — Sai Abhyankkar/);
  assert.match(content.text,/music\.apple\.com\/in\/album\/o-m-special-duty\/22\?i=23\n/);
  assert.match(content.text,/music\.youtube\.com\/search\?q=om\+special\+duty/);
  assert.doesNotMatch(content.text,/invalid\.example|uo=4/);
  assert.equal(content.audio,undefined);
  assert.equal(content.linkPreview,null);
  let preview=0;
  const wire=await generateWAMessageContent(content,{getUrlInfo:async()=>{preview++}});
  assert.equal(wire.extendedTextMessage.text,content.text);
  assert.equal(preview,0);
  assert.deepEqual(f.requests.map(r=>r.url.hostname),['commons.wikimedia.org','itunes.apple.com']);
  const apple=f.requests[1];
  assert.equal(apple.url.searchParams.get('country'),'IN');
  assert.equal(apple.url.searchParams.get('term'),'om special duty');
  assert.equal(apple.opts.redirect,'error');
  assert.ok(f.requests.every(r=>!r.url.href.includes(ownerNumber)&&!r.url.href.includes('120000000000001')));
  await f.send('.listen om special duty');
  assert.equal(f.requests.length,2);
  assert.equal(f.sent[1].jid,owner);
});

test('title variants and artist plus track use the direct URL. An unrelated version is rejected',async t=>{
  const f=await fixture(t,()=>Response.json({results:[
    {...meta,trackName:'O.M Special Duty Karaoke',trackId:24,trackViewUrl:'https://music.apple.com/in/album/wrong/22?i=24'},
    {...meta,trackName:'O.M Special Duty (From "Example")'}
  ]}));
  await f.send('.listen Sai Abhyankkar OM Special Duty');
  assert.match(f.sent[0].content.text,/i=23/);
  assert.doesNotMatch(f.sent[0].content.text,/Karaoke/);
  assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].url.hostname,'itunes.apple.com');
});

test('unsafe redirects, unmatched results, outages and oversized metadata still produce a labeled search link',async t=>{
  for (const lookup of [
    ()=>Response.json({results:[{...meta,trackName:'Other Song'}]}),
    ()=>Response.json({results:[{...meta,trackViewUrl:'https://music.apple.com.invalid/track'}]}),
    ()=>Response.json({results:[{...meta,trackViewUrl:'https://music.apple.com/in/album/song/22?i=99'}]}),
    ()=>Response.redirect('https://invalid.example/track.mp3'),
    ()=>new Response('x'.repeat(270000),{headers:{'content-type':'application/json'}}),
    ()=>{throw new Error('offline')}
  ]) {
    const f=await fixture(t,lookup);
    await f.send('.listen OM Special Duty');
    assert.match(f.sent[0].content.text,/^Search YouTube Music/);
    assert.doesNotMatch(f.sent[0].content.text,/Apple|invalid\.example/);
    assert.equal(f.requests.length,1);
  }
});

test('store cooldown honors a 429 and Malayalam queries are escaped safely',async t=>{
  const f=await fixture(t,()=>new Response('',{status:429,headers:{'retry-after':'250'}}));
  await f.send('.listen മഴ പാട്ട്');
  await f.send('.listen പാട്ട്');
  assert.equal(f.requests.length,1);
  assert.equal(new URL(f.sent[0].content.text.split('\n')[1]).searchParams.get('q'),'മഴ പാട്ട്');
  assert.match(f.sent[1].content.text,/Search YouTube Music/);
});

test('owner bulk imports two MP3 documents and .PLAY prioritizes the audio even with different punctuation',async t=>{
  const f=await fixture(t);
  await f.send(f.file('Before.mp3'));
  await f.send('.import on');
  await f.send(f.file('O.M Special Duty - Sai Abhyankkar.mp3'));
  await f.send(f.file('മഴ പാട്ട്.MP3'));
  await f.send('.import off');
  await f.send(f.file('After.mp3'));
  await f.send('.PLAY OM SPECIAL DUTY',group);
  assert.equal(f.downloads.length,2);
  assert.equal(f.requests.length,0);
  assert.deepEqual((await readdir(f.root)).sort(),['O.M Special Duty - Sai Abhyankkar.mp3','മഴ പാട്ട്.mp3']);
  const {jid,content}=f.sent.at(-1);
  assert.equal(jid,group);
  assert.equal(content.mimetype,'audio/mpeg');
  assert.equal(content.ptt,false);
  assert.deepEqual(await readFile(content.audio.url),testAudio);
  await f.send('.play മഴ പാട്ട്');
  assert.equal(f.sent.at(-1).content.mimetype,'audio/mpeg');
});

test('import requires explicit private opt-in and never writes a path, group media or unrelated document',async t=>{
  const f=await fixture(t);
  await f.send('.import on',group);
  await f.send(f.file('One.mp3'));
  await f.send('.import on',stranger);
  await f.send(f.file('Two.mp3'));
  await f.send('.import on');
  await f.send(f.file('../Escape.mp3'));
  await f.send(f.file('Group.mp3'),group);
  await f.send(f.file('Foreign.mp3'),stranger);
  await f.send(f.file('Caption.mp3','something else'));
  await f.send({audioMessage:{mimetype:'audio/mpeg',ptt:true}});
  await f.send({documentMessage:{fileName:'Other.pdf',mimetype:'application/pdf'}});
  assert.equal(f.downloads.length,0);
  assert.deepEqual(await readdir(f.root),[]);
  await f.send(f.file('O.M Test.mp3'));
  await f.send(f.file('OM Test.mp3'));
  assert.equal(f.downloads.length,1);
  assert.match(f.sent.at(-1).content.text,/taken/);
});

test('local-only mode, owner checks and the link-off setting prevent metadata requests',async t=>{
  const f=await fixture(t,undefined,{online:false});
  await f.send('.listen OM Special Duty');
  await f.send('.play OM Special Duty');
  assert.equal(f.requests.length,0);
  const g=await fixture(t,undefined,{listenLinks:false});
  await g.send('.listen OM Special Duty');
  await g.send('.play OM Special Duty');
  assert.equal(g.requests.length,1);
  assert.equal(g.requests[0].url.hostname,'commons.wikimedia.org');
  assert.match(g.sent.at(-1).content.text,/No matching CC0/);
  const h=await fixture(t);
  await h.send('.listen OM Special Duty',group,stranger);
  await h.send('.listen https://invalid.example');
  await writeFile(join(h.root,'O.M Special Duty.mp3'),testAudio);
  await h.send('.play OM Special Duty');
  assert.equal(h.requests.length,0);
  assert.equal(h.sent.at(-1).content.mimetype,'audio/mpeg');
});
