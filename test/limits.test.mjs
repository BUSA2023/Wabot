import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCommons } from '../commons.mjs';
import { createSongHandler } from '../play.mjs';

const silence = await readFile(new URL('./catalog-silence.mp3', import.meta.url));
const ok = async () => ({seconds:16});
const ownerNumber='15550100001';
const song='Blue Horizon';
const api='commons.wikimedia.org';
const media='upload.wikimedia.org';
const page = {
  pageid:22, index:1, ns:6, title:'File:Blue Horizon.wav',
  imageinfo:[{extmetadata:{
    License:{value:'cc0'},LicenseShortName:{value:'CC0'},
    LicenseUrl:{value:'https://creativecommons.org/publicdomain/zero/1.0/'}
  }}],
  videoinfo:[{duration:16, derivatives:[{type:'audio/mpeg',transcodekey:'mp3',
    src:'https://upload.wikimedia.org/wikipedia/commons/transcoded/0/0a/Blue_Horizon.wav/Blue_Horizon.wav.mp3'}]}]
};
function results() {return Response.json({query:{pages:[page]}})}
function audio() {return new Response(silence,{headers:{'content-type':'audio/mpeg'}})}
function limited(after, status=429) {
  return new Response('', {status,headers:after ? {'retry-after':after} : {}});
}
function client(responder) {
  let time=Date.parse('2026-12-26T08:00:00Z');
  const calls=[];
  const waits=[];
  const f=async(url,opts)=>{
    calls.push({url,opts,time});
    return responder(new URL(url),calls.length);
  };
  const service=createCommons(f,{now:()=>time,sleep:async ms=>{waits.push(ms);time+=ms}});
  return {...service,calls,waits,advance:ms=>{time+=ms}};
}

test('long Retry-After blocks extra lookups and expires at the correct time',async()=>{
  const s=client((url,n)=>n===1?limited('90'):results());
  await assert.rejects(s.search(song),/Wikimedia search.*90 seconds/);
  s.advance(54000);
  await assert.rejects(s.search('Other song'),/36 seconds/);
  assert.equal(s.calls.length,1);
  assert.equal(s.waits.length,0);
  s.advance(36000);
  assert.equal((await s.search(song))[0].title,song);
  assert.equal(s.calls.length,2);
  assert.match(s.calls[0].opts.headers['User-Agent'],/https:\/\//);
});

test('HTTP date on a 503 and MediaWiki ratelimited errors both pause the queue',async()=>{
  const s=client((url,n)=>n===1?limited('Sat, 26 Dec 2026 08:01:15 GMT',503):Response.json({error:{code:'ratelimited'}}));
  await assert.rejects(s.search(song),/75 seconds/);
  s.advance(75001);
  await assert.rejects(s.search(song),/60 seconds/);
  await assert.rejects(s.search('Other test'),/60 seconds/);
  assert.equal(s.calls.length,2);
});

test('a short wait gets one retry, with no early attempt or loop',async()=>{
  const s=client((url,n)=>n===1?limited('3'):results());
  await s.search(song);
  assert.equal(s.calls.length,2);
  assert.ok(s.calls[1].time - s.calls[0].time >= 3000);
  const t=client(()=>limited('1'));
  await assert.rejects(t.search(song),/rate-limiting/);
  assert.deepEqual(t.waits,[1050]);
  assert.equal(t.calls.length,2);
});

test('a failed audio request is distinct from a limited search and does not poison the cache',async()=>{
  const s=client((url,n)=>url.hostname===api?results():n===2?limited('30'):audio());
  const [track]=await s.search(song);
  await assert.rejects(s.temporaryMp3(track,ok),/Wikimedia download.*30 seconds/);
  await assert.rejects(s.temporaryMp3(track,ok),/30 seconds/);
  assert.equal((await s.search('cached')).length,0);
  assert.equal(s.calls.length,2);
  s.advance(30000);
  assert.deepEqual((await s.temporaryMp3(track,ok)).audio,silence);
  assert.equal(s.calls.length,3);
});

test('concurrent duplicate queries and MP3 requests merge, including during a later cooldown',async()=>{
  const s=client((url,n)=>n===1?results():n===2?audio():limited('300'));
  const requests=await Promise.all([s.search('blue horizon'),s.search(' Blue_horizon.mp3 ')]);
  assert.equal(s.calls.length,1);
  const copies=await Promise.all(requests.map(([t])=>s.temporaryMp3(t,ok)));
  assert.equal(s.calls.length,2);
  assert.notEqual(copies[0].audio,copies[1].audio);
  copies[1].audio.fill(0);
  await assert.rejects(s.search('Other'),/5 minutes/);
  assert.equal((await s.search('cached'))[0].title,song);
  const [track]=await s.search(song);
  const play=await s.temporaryMp3(track,ok);
  assert.deepEqual(play.audio,silence);
  assert.equal(s.calls.length,3);
  s.advance(86400001);
  assert.equal((await s.search('cached')).length,0);
});

test('cached MP3s are bounded and only successfully inspected audio is retained',async()=>{
  const s=client(url=>url.hostname===api?results():audio());
  const [track]=await s.search(song);
  await assert.rejects(s.temporaryMp3(track,async()=>({error:'bad'})),/audio check/);
  assert.equal((await s.search('cached')).length,0);
  assert.deepEqual((await s.temporaryMp3(track,ok)).audio,silence);
  assert.equal(s.calls.length,3);
  await assert.rejects(s.temporaryMp3({...track},ok),/Search for this song again/);
});

test('backup results work during a Wikimedia cooldown, and external redirects are refused',async()=>{
  const s=client(url=>url.hostname===api?limited('60'):new Response('',{status:302,headers:{location:'https://invalid.example/track.mp3'}}));
  await assert.rejects(s.search(song),/60 seconds/);
  const tracks=await s.search('freepd');
  assert.equal(tracks.length,5);
  const [track]=await s.search('Connecting Rainbows');
  assert.equal(track.provider,'FreePD');
  assert.equal(s.calls.length,1);
  assert.equal((await s.search('Rainbows'))[0].title,track.title);
  await assert.rejects(s.temporaryMp3(track,ok),/file location/);
  assert.equal(s.calls.length,2);
  assert.equal(new URL(s.calls[1].url).hostname,'archive.org');
  assert.equal(s.calls[1].opts.redirect,'manual');
});

test('same-chat .search cached and .play #1 work while online search is limited',async()=>{
  const calls=[],sent=[];
  const sock={async sendMessage(jid,content){sent.push({jid,content})}};
  const handle=createSongHandler({ownerNumber,online:true,listenLinks:true,youtubeSearch:false,songsDir:'./test/nonexistent',uploadDir:'./test/nonexistent',
    fetchImpl:async url=>{calls.push(url);return calls.length===1?results():new URL(url).hostname===media?audio():limited('90')}});
  const group='1200011111@g.us';
  for (const text of ['.play Blue Horizon','.play Other','.search cached','.play #1']) {
    await handle(sock,{key:{id:String(sent.length+1),remoteJid:group,participant:ownerNumber+'@s.whatsapp.net'},message:{conversation:text}});
  }
  assert.deepEqual(calls.map(u=>new URL(u).hostname),[api,media,api,'itunes.apple.com']);
  assert.match(sent[1].content.text,/Search YouTube Music/);
  assert.equal(sent.length,4);
  assert.match(sent[1].content.text,/90 seconds/);
  assert.match(sent[2].content.text,/Recently downloaded.*\n1. Blue Horizon/);
  assert.equal(sent[3].jid,group);
  assert.deepEqual(sent[3].content.audio,silence);
});

test('browse all 49 backup titles without contacting any catalog', async () => {
  const s=client(()=>{throw new Error('unexpected request')});
  const titles=new Set();
  for (let i=1;i<=10;i++) {
    const list=await s.search('freepd '+i);
    for(const track of list) titles.add(track.title);
  }
  assert.equal(titles.size,49);
  await assert.rejects(s.search('freepd 11'),/page from 1 to 10/);
  assert.equal(s.calls.length,0);
});
