// Optional add-on for WA RadioBot Studio. Include after the original script.
// All selected files stay in this browser tab. No WhatsApp connection is made.
(() => {
  const input = document.querySelector('#chat-input');
  const chat = document.querySelector('#chat-box');
  if (!input || !chat || typeof window.processBotCommand !== 'function' || document.querySelector('#studio-mp3')) return;

  const original = window.processBotCommand;
  let files = [];
  let player;
  let currentUrl;
  const normalize = s => s.normalize('NFKC').toLowerCase().trim().replace(/\.mp3$/i, '')
    .replace(/[\u200b-\u200d\ufeff]/gu, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  const node = (tag, value, styles) => {
    const el = document.createElement(tag);
    el.textContent = value;
    el.style.cssText = styles;
    return el;
  };
  const bubble = (text, mine = false) => {
    const el = node('div', text, 'white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.5;padding:10px 13px;margin-top:10px;border-radius:13px;color:#f1f5f9;' +
      (mine ? 'margin-left:auto;width:fit-content;max-width:85%;background:#005c4b' : 'width:94%;background:#202c33'));
    chat.append(el);
    chat.scrollTop = chat.scrollHeight;
    return el;
  };
  const bar = node('div', '', 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:#111e25;padding:8px 12px;color:#cbd5e1;font-size:12px');
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.id = 'studio-mp3';
  picker.multiple = true;
  picker.accept = '.mp3,audio/mpeg';
  picker.hidden = true;
  const button = (caption, action) => {
    const btn = node('button', caption, 'border:1px solid #36625b;border-radius:8px;background:#133b35;color:#7ff2cd;font:inherit;font-weight:600;cursor:pointer;padding:5px 9px');
    btn.type = 'button';
    btn.addEventListener('click', action);
    return btn;
  };
  const status = node('span', 'Local preview only', 'flex:1 1 90px');
  const choose = button('Select MP3s', () => picker.click());
  bar.append(picker, choose, button('.play', () => { input.value = '.play '; input.focus(); }), status);
  input.closest('form').before(bar);
  input.placeholder = '.play My Song or !list';
  const clearPlayer = () => {
    if (player) {
      player.pause();
      player.removeAttribute('src');
      player.remove();
      player = null;
    }
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = null;
  };
  picker.addEventListener('change', () => {
    clearPlayer();
    files = [...picker.files].filter(f => /\.mp3$/i.test(f.name) && f.size && f.size <= 16 * 1024 * 1024)
      .map(file => ({ file, title: file.name.slice(0, -4), id: normalize(file.name) })).filter(t => t.id);
    status.textContent = 'Local preview · ' + files.length + ' MP3' + (files.length === 1 ? '' : 's');
    if (!files.length) bubble('Choose an MP3 up to 16 MiB.');
    else {
      input.value = '.play ' + files[0].title;
      bubble('Ready to preview. Press Send or type .songs to see your selection. These files stay in this tab.');
      input.focus();
    }
  });
  window.processBotCommand = function (raw) {
    const text = String(raw).trim();
    const match = /^\.(play|songs)(?:\s+([\s\S]+))?$/i.exec(text);
    if (!match) return original.apply(this, arguments);
    bubble(text, true);
    if (!files.length) {
      bubble('Choose your MP3s with “Select MP3s” below. This preview stays in your browser.');
      return;
    }
    const title = (match[2] || '').trim();
    const q = normalize(title);
    const list = match[1].toLowerCase() === 'songs';
    if (!list && !q) { bubble('Type .play followed by a song name.'); return; }
    const exactTitle = title.toLowerCase().replace(/\.mp3$/i, '').normalize('NFC');
    let found = files.filter(t => t.title.toLowerCase().normalize('NFC') === exactTitle);
    if (!found.length) found = files.filter(t => t.id === q);
    if (!found.length) found = files.filter(t => q.split(' ').every(w => t.id.includes(w)));
    if (!found.length) { bubble('No matching MP3. Type .songs to list your local files.'); return; }
    if (list || found.length > 1) {
      bubble((list ? 'Local MP3s' : 'More than one match. Type .play and the full title.') +
        '\n' + found.slice(0, 20).map(t => '• ' + t.title).join('\n') + (found.length > 20 ? '\n… Type more of the name.' : ''));
      return;
    }
    clearPlayer();
    currentUrl = URL.createObjectURL(found[0].file);
    const msg = bubble('Local audio · ' + found[0].title);
    player = document.createElement('audio');
    player.controls = true;
    player.preload = 'metadata';
    player.style.cssText = 'display:block;width:100%;max-width:100%;margin-top:8px;height:42px';
    player.src = currentUrl;
    player.addEventListener('error', () => bubble('This browser could not play the selected MP3.'), {once: true});
    msg.append(player);
    chat.scrollTop = chat.scrollHeight;
  };
})();
