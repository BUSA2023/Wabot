(() => {
  'use strict';
  const el = id => document.getElementById(id);
  let key, poll, idle, generation = 0;

  function clearCodes() {
    el('qr').removeAttribute('src');
    el('qr').hidden = el('code').hidden = el('hint').hidden = true;
    el('code').textContent = '';
  }

  function lock(message = '') {
    generation++;
    clearTimeout(poll);
    clearTimeout(idle);
    key = '';
    clearCodes();
    el('token').value = '';
    el('live').hidden = true;
    el('entry').hidden = false;
    el('error').textContent = message;
    el('error').hidden = !message;
    el('unlock').disabled = false;
  }

  function render(state) {
    const {stage, image, code, backend, saved, canRequest, limited, wait} = state;
    const descriptions = {
      connecting: ['Getting your QR code', 'Waiting for WhatsApp…'],
      qr: ['Scan with WhatsApp', 'This QR code refreshes automatically.'],
      expired: ['QR code expired', wait ? 'Try again in ' + wait + ' seconds.' : 'Start a new scan when you’re ready.'],
      idle: ['Ready to link', 'Request a new QR code to continue.'],
      passkey: ['Passkey required', 'Follow the instructions in WhatsApp on the bot phone.'],
      stopped: ['Connection stopped', 'Check the private Render logs before trying again.'],
      linking: ['Connecting to WhatsApp', 'Keep your phone online while WhatsApp reconnects.'],
      saving: ['Saving login', 'Waiting for storage confirmation…'],
      connected: ['WhatsApp connected', !saved ? 'Login could not be saved. Check storage in Render.' :
        backend === 'postgres' ? 'Login saved in encrypted PostgreSQL storage. Wabot will reconnect after a restart.' :
        'Login saved locally. You need persistent storage to keep it after redeploys.']
    };
    el('entry').hidden = true;
    el('live').hidden = false;
    [el('title').textContent, el('detail').textContent] = descriptions[stage];
    if (!image) clearCodes();
    else {
      if (el('qr').getAttribute('src') !== image) el('qr').src = image;
      el('qr').hidden = false;
      el('code').textContent = code || '';
      el('code').hidden = !code;
      el('hint').hidden = !code && canRequest;
      el('hint').textContent = code ? 'Select “Link with phone number instead” on the bot phone.' :
        limited ? 'WhatsApp paused phone codes. Use the QR code.' : 'Phone code unavailable. You can scan the QR code.';
    }
    el('phone').hidden = !canRequest;
    el('again').hidden = !['idle','expired'].includes(stage) || wait > 0;
    if (['connected','stopped','passkey'].includes(stage)) key = '';
    else if (el('again').hidden) poll = setTimeout(() => request('status'), 2000);
  }

  async function request(action) {
    const current = ++generation;
    clearTimeout(poll);
    el('unlock').disabled = el('again').disabled = el('phone').disabled = true;
    try {
      const response = await fetch('/pair/' + action, {
        method: action === 'status' ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + key },
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000)
      });
      if (current !== generation) return;
      if (response.status === 401) return lock('Check your pairing token and try again.');
      if (response.status === 409) {
        clearCodes();
        poll = setTimeout(() => request('status'), 300);
        return;
      }
      if (!response.ok) throw Error();
      const state = await response.json();
      if (current === generation) render(state);
    } catch {
      if (current === generation) lock('Could not reach Wabot. Check your connection and try again.');
    } finally {
      if (current === generation) el('unlock').disabled = el('again').disabled = el('phone').disabled = false;
    }
  }

  el('entry').onsubmit = event => {
    event.preventDefault();
    key = el('token').value.trim();
    el('token').value = '';
    if (!/^[a-f0-9]{64}$/i.test(key)) return lock('Paste the 64-character pairing token from Render.');
    el('error').hidden = true;
    idle = setTimeout(() => lock(), 5 * 60 * 1000);
    request('start');
  };
  el('again').onclick = () => request('start');
  el('phone').onclick = () => request('code');
  el('lock').onclick = () => lock();
  window.addEventListener('pagehide', () => lock());
  lock();
})();
