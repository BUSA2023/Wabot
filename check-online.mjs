// Optional live CC0 search and download. No WhatsApp connection or login.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareWAMessageMedia } from 'baileys';
import { createSongHandler } from './play.mjs';

const title = process.argv.includes('--backup') ? 'Connecting Rainbows' : 'Emotional Piano';
console.log('Checking a CC0 recording:', title);
const dir = await mkdtemp(join(tmpdir(), 'wa-play-check-'));
try {
  const ownerNumber = '15550100001';
  const handle = createSongHandler({ ownerNumber, online: true, songsDir: dir, uploadDir: dir });
  const msg = {
    key: { remoteJid: '1201111111@g.us', participant: ownerNumber + '@s.whatsapp.net', id: 'OFFLINE-TEST' },
    message: { conversation: '.play ' + title }
  };
  let prepared = false;
  const socket = {
    async sendMessage(jid, content, opts) {
      if (content.text) { console.error(content.text); return; }
      if (jid !== msg.key.remoteJid || opts.quoted !== msg) throw new Error('Wrong chat');
      const media = await prepareWAMessageMedia(content, {
        jid,
        upload: async () => ({ mediaUrl: 'https://offline.invalid/mock', directPath: '/mock' })
      });
      const audio = media.audioMessage;
      if (audio?.mimetype !== 'audio/mpeg' || audio.ptt !== false || !audio.seconds) throw new Error('Incorrect audio');
      prepared = true;
      console.log('MP3 ready:', Number(audio.fileLength), 'bytes,', audio.seconds, 'seconds. No message was sent.');
    }
  };
  await handle(socket, msg);
  if (!prepared) process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
