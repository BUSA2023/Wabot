import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, rm, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bestVideo,videoId,watchPage,createVideoSearch} from '../youtube.mjs';
import {createSongHandler} from '../play.mjs';

const id='8MDmdvlh3VU';
const page='https://www.youtube.com/watch?v='+id;
test('ytdl-core extracts an ID from a watch, mobile, music, short or shared link',()=>{
  for(const url of [page,'https://youtu.be/'+id+'?si=private','https://music.youtube.com/watch?v='+id,'https://m.youtube.com/watch?v='+id,'https://youtube.com/shorts/'+id]) {
    assert.equal(videoId(url),id);
    assert.equal(watchPage(videoId(url)),page);
  }
  for(const url of ['https://www.youtube.com.invalid/watch?v='+id, 'https://www.youtube.com@invalid.example/watch?v='+id, 'https://youtu.be/'+id+'abc','https://youtu.be/boo','http://youtube.com/watch?v='+id,'https://youtube.com/playlist?list=whatever','https://invalid.example']) {
    assert.equal(videoId(url),undefined);
  }
});

test('rank the recording by title and artist without confusing a remix or unrelated result',async()=>{
  const rows=[
    {id:'Abcdefghij1',title:'OM Special Duty - 8D Audio',channel:'8D'},
    {id:'Abcdefghij2',title:'OM Special Duty',channel:'Others'},
    {id,title:'O.M Special Duty (From "Sample")',channel:'Sai Abhyankkar'},
    {id:'Abcdefghij3',title:'OM Special Duty Karaoke',channel:'Sai Abhyankkar'}];
  assert.equal(bestVideo(rows,'OM SPECIAL DUTY','Sai Abhyankkar'),page);
  assert.equal(bestVideo(rows,'Something unrelated'),undefined);
  assert.equal(bestVideo([{id:'invalid',title:'OM SPECIAL DUTY'}],'OM SPECIAL DUTY'),undefined);
  assert.equal(await createVideoSearch(false)('Sample'),undefined);
});

test('a YouTube link returns only its clean watch page or a matching MP3 supplied by the owner',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'wa-yt-id-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const ownerNumber='15550100001',group='12000000000@g.us';
  const sent=[];let calls=0;
  const h=createSongHandler({ownerNumber,songsDir:dir,uploadDir:dir,online:true,listenLinks:true,
    fetchImpl:async()=>{calls++;throw new Error('unexpected network')}});
  const sock={sendMessage:async(to,body)=>{assert.equal(to,group);sent.push(body)}};
  const send=async text=>h(sock,{key:{id:String(sent.length+1),remoteJid:group,participant:ownerNumber+'@s.whatsapp.net'},message:{conversation:text}});
  await send('.play https://youtu.be/'+id+'?si=private');
  assert.equal(sent[0].text,'Open on YouTube\n'+page);
  assert.equal(sent[0].linkPreview,null);
  const path=join(dir,'Demo ['+id+'].mp3');
  await writeFile(path,await readFile(new URL('./silence.mp3',import.meta.url)));
  await send('.play '+page);
  assert.equal(sent[1].audio.url,path);
  assert.equal(sent[1].ptt,false);
  await send('.listen '+page);
  assert.equal(sent[2].text,sent[0].text);
  await send('.play https://invalid.example/file.mp3');
  assert.match(sent[3].text,/valid HTTPS YouTube/);
  assert.equal(calls,0);
});
