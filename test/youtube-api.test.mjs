import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSongHandler } from '../play.mjs';
import { createVideoSearch } from '../youtube.mjs';

const videoId='8MDmdvlh3VU';
const link='https://www.youtube.com/watch?v='+videoId;
const key='unit-test-only-'+randomUUID();
const title='OM SPECIAL DUTY';
const item=(id, name)=>({id:{videoId:id},snippet:{title:name, channelTitle:'Sai Abhyankkar - Topic'}});
const results=()=>Response.json({items:[item('zzzzzzzzzzz','OM Special Duty remix'),item(videoId,'O.M Special Duty (From &quot;Example&quot;)')]});
const direct=(fetchImpl,more={})=>createVideoSearch(true,{apiKey:key,region:'IN',fetchImpl,warn:()=>{},...more});

test('official public search sends only metadata parameters, no cookies, and caches a duplicate request',async()=>{
  const calls=[];
  const find=direct(async (url,opts)=>{calls.push({url:new URL(url),opts});return results()});
  assert.deepEqual(await Promise.all([find(title),find('om special duty')]),[link,link]);
  assert.equal(await find(title),link);
  assert.equal(calls.length,1);
  const {url,opts}=calls[0];
  assert.equal(url.origin+url.pathname,'https://youtube.googleapis.com/youtube/v3/search');
  assert.equal(url.searchParams.get('part'),'snippet');
  assert.equal(url.searchParams.get('q'),'om special duty');
  assert.equal(url.searchParams.get('type'),'video');
  assert.equal(url.searchParams.get('regionCode'),'IN');
  assert.equal(url.searchParams.has('key'),false);
  assert.equal(url.href.includes(key),false);
  assert.equal(opts.headers['X-Goog-Api-Key'],key);
  assert.equal(opts.credentials,'omit');
  assert.equal(opts.redirect,'error');
  assert.ok(opts.signal);
  assert.deepEqual(Object.keys(opts.headers).sort(),['Accept','X-Goog-Api-Key']);
});
test('does not issue any request without a key or when search is off',async()=>{
  let calls=0;
  const fake=()=>{calls++;return results()};
  for(const find of [direct(fake,{apiKey:''}),createVideoSearch(false,{apiKey:key,fetchImpl:fake})])
    assert.equal(await find(title),undefined);
  assert.equal(calls,0);
});
test('honors provider cooldowns and never logs the response body or key',async()=>{
  let now=100000,calls=0;
  const notes=[];
  const find=direct(async()=>++calls===1 ? new Response(key,{status:429,headers:{'Retry-After':'120'}}):results(),
    {clock:()=>now,warn:text=>notes.push(text)});
  assert.equal(await find(title),undefined);
  now+=119999;
  assert.equal(await find('Different'),undefined);
  assert.equal(calls,1);
  now++;
  assert.equal(await find(title),link);
  assert.equal(calls,2);
  assert.doesNotMatch(notes.join(' '),new RegExp(key));
});
test('fails safely on network errors, invalid IDs, bad responses and unavailable quota',async()=>{
  for(const fake of [
    ()=>{throw new Error(key)},()=>new Response('html'),
    ()=>Response.json({items:[item('invalid /id',title)]}),
    ()=>Response.json({items:[item(videoId,'Nothing similar')]}),
    ()=>Response.json({items:[]}),()=>Response.json({items:'no'}),
    ()=>Response.json({items:[]},{headers:{'Content-Length':'9999999'}}),
    ()=>Response.json({error:{message:key}},{status:403})
  ]) {
    const notes=[];
    assert.equal(await direct(fake,{warn:value=>notes.push(value)})(title),undefined);
    assert.ok(!notes.join('').includes(key));
  }
});

async function bot(t,more={}) {
  const root=await mkdtemp(join(tmpdir(),'yt-api-test-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const owner='15550100001';
  const group='13000000000@g.us';
  const calls=[],sent=[];
  const handle=createSongHandler({ownerNumber:owner,songsDir:root,uploadDir:root,online:true,listenLinks:true,
    youtubeSearch:true,youtubeApiKey:key,playAsFile:false,fetchImpl:async(address,options)=>{
      const url=new URL(address);
      calls.push({url,options});
      if(url.hostname==='commons.wikimedia.org') return Response.json({query:{pages:[]}});
      if(url.hostname==='itunes.apple.com') return Response.json({results:[]});
      if(url.hostname==='youtube.googleapis.com') return results();
      throw Error('Unexpected provider');
    },...more});
  const sock={status:'open',sendMessage:async(jid,content,opts)=>sent.push({jid,content,opts})};
  const send=async (text,who=owner)=>{
    const msg={key:{remoteJid:group,participant:who+'@s.whatsapp.net',id:randomUUID()},message:{conversation:text}};
    await handle(sock,msg);
    return msg;
  };
  return {send,calls,sent,root,group};
}

test('owner .yt sends one same-chat link and never queries a media URL or the other catalogs',async t=>{
  const {send,calls,sent,group}=await bot(t);
  await send('.yt '+title,'15550100999');
  assert.equal(calls.length,0);
  assert.equal(sent.length,0);
  const m=await send('.YT '+title);
  assert.equal(sent[0].jid,group);
  assert.equal(sent[0].opts.quoted,m);
  assert.equal(sent[0].content.text,'Open on YouTube\n'+link);
  assert.equal(sent[0].content.linkPreview,null);
  assert.equal(sent[0].content.audio,undefined);
  assert.deepEqual(calls.map(x=>x.url.hostname),['youtube.googleapis.com']);
  assert.ok(!JSON.stringify(sent).includes(key));
  await send('.yt https://youtu.be/'+videoId+'?si=hidden');
  assert.equal(sent[1].content.text,'Open on YouTube\n'+link);
  assert.equal(calls.length,1);
});
test('normal .play searches the file catalogs first and .listen reuses the public result',async t=>{
  const {send,calls,sent}=await bot(t);
  await send('.PLAY '+title);
  assert.deepEqual(calls.map(x=>x.url.hostname),['commons.wikimedia.org','itunes.apple.com','youtube.googleapis.com']);
  assert.equal(calls.filter(x=>JSON.stringify(x.options).includes(key)).length,1);
  assert.ok(sent[0].content.text.includes(link));
  await send('.listen '+title);
  assert.equal(sent[1].content.text,'Open on YouTube\n'+link);
  assert.equal(calls.length,3);
});
test('a saved MP3 takes priority over API lookup and reactions are preserved for a connected bot',async t=>{
  const f=await bot(t);
  const path=join(f.root,'OM Special Duty.mp3');
  await copyFile(new URL('./silence.mp3',import.meta.url),path);
  await f.send('.play '+title);
  assert.equal(f.calls.length,0);
  assert.equal(f.sent[0].content.react.text,'⬆️');
  assert.equal(f.sent[1].content.audio.url,path);
  assert.equal(f.sent[2].content.react.text,'✅');
});
test('Malayalam titles get a usable search link if the key is not configured',async t=>{
  const f=await bot(t,{youtubeApiKey:''});
  await f.send('.yt മഴ പാട്ട്');
  const url=new URL(f.sent[0].content.text.split('\n')[1]);
  assert.equal(url.origin,'https://music.youtube.com');
  assert.equal(url.searchParams.get('q'),'മഴ പാട്ട്');
  assert.equal(f.calls.length,0);
});
