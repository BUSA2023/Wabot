import { timingSafeEqual } from 'node:crypto';
import { defaultReconnectPolicy, DisconnectReason } from 'baileys';
import QRCode from 'qrcode';

// Baileys puts the WhatsApp IQ error number in Boom.data. The outer
// status may simply be 500. Never serialize arbitrary server text or JIDs.
export function diagnose(error) {
  const status = [error?.data, error?.output?.statusCode].find(n =>
    Number.isInteger(n) && n >= 400 && n <= 599);
  const reason = {
    400: 'Bad request. Check BOT_NUMBER and WhatsApp registration.',
    401: 'Unauthorized.', 403: 'Forbidden.', 404: 'Account or endpoint unavailable.',
    408: 'Timed out.', 409: 'Conflicting request.', 428: 'Connection closed.',
    429: 'Rate limited. Wait before requesting another code.',
    500: 'Server or protocol error.', 503: 'Service unavailable.'
  };
  if (status === 429 || /rate[- ]?overlimit|too many requests|rate limit/i.test(error?.message ?? ''))
    return { message: reason[429], retry: false, limited: true };
  if (['ETIMEDOUT','ECONNRESET','EAI_AGAIN','ENOTFOUND'].includes(error?.code))
    return { message: 'Network error ' + error.code + '.', retry: true };
  return {
    message: status ? 'Status ' + status + '. ' + (reason[status] ?? 'Request rejected.') : 'Unknown protocol error.',
    retry: !status || status >= 500 || status === 408 || status === 428
  };
}

export function createPairing({ token, log = console.log, now = Date.now } = {}) {
  if (token !== undefined && (!/^[a-f0-9]{64}$/i.test(token) || token.toLowerCase() === process.env.SESSION_DATA?.trim().toLowerCase()))
    throw new Error('Generate a separate random 64-hex PAIRING_TOKEN. Never reuse SESSION_DATA.');
  const expected = token && Buffer.from('Basic ' + Buffer.from('bot:' + token).toString('base64'));
  let attempts = 0, epoch = 0, timer, busy = false, blocked = false, limited = false;
  let qr = '', code = '', issued = 0, finished = false, stopped = false;

  function clearWindow() {
    epoch++;
    clearTimeout(timer);
    timer = undefined;
    busy = false;
    qr = code = '';
  }

  function finish() {
    finished = true;
    clearWindow();
  }

  async function request(sock, auth, number) {
    if (finished || blocked || stopped || busy || timer || code || !qr || attempts >= 3 || auth.state.creds.account) return;
    const current = epoch;
    busy = true;
    attempts++;
    try {
      const value = await sock.requestPairingCode(number);
      if (current !== epoch || auth.state.creds.account) return;
      if (typeof value !== 'string' || !/^[A-Z0-9]{8}$/i.test(value)) throw new Error('Invalid code');
      code = value;
      issued = now();
      log(expected ? 'New code ready on the private /pair page.' :
        'Private pairing code for the bot phone (never share): ' + code);
    } catch (err) {
      if (current !== epoch || auth.state.creds.account) return;
      const issue = diagnose(err);
      limited = !!issue.limited;
      blocked = !issue.retry || attempts >= 3;
      const delay = attempts === 1 ? 30 : 60;
      log('Pairing request ' + attempts + '/3 failed. ' + issue.message +
        (blocked ? ' Phone code retries stopped.' : ' Retrying in ' + delay + ' seconds.'));
      if (!blocked) {
        timer = setTimeout(() => {
          timer = undefined;
          if (current === epoch) void request(sock, auth, number);
        }, delay * 1000);
        timer.unref?.();
      }
    } finally {
      if (current === epoch) busy = false;
    }
  }

  async function update(event, sock, auth, number) {
    if (event.connection === 'open' || event.isNewLogin || event.passkeyRequired || auth.state.creds.account)
      return finish();
    if (event.connection === 'close') return clearWindow();
    if (event.connection === 'connecting') clearWindow();
    if (!event.qr || finished || stopped) return;
    qr = event.qr;
    // QR rotation alone does not invalidate a working phone code.
    if (code && now() - issued >= 120000) code = '';
    await request(sock, auth, number);
  }

  function reconnect(info) {
    if (finished || info.statusCode === DisconnectReason.restartRequired) return defaultReconnectPolicy(info);
    clearWindow();
    if (limited || info.attempt > 2 || ![408, 428, 503].includes(info.statusCode) ||
        (!expected && (blocked || attempts >= 3))) return false;
    const seconds = 60 * info.attempt;
    log('Pairing window closed. Reconnecting in ' + seconds + ' seconds.');
    return seconds * 1000;
  }

  async function serve(req, res) {
    if (!expected || finished || req.url !== '/pair' || req.method !== 'GET') return false;
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!req.socket.encrypted && req.headers['x-forwarded-proto'] !== 'https' && !local) return false;
    const headers = {
      'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer',
      'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY',
      'Content-Security-Policy':"default-src 'none'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    };
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401, { ...headers, 'WWW-Authenticate':'Basic realm="Wabot pairing"' });
      res.end();
      return true;
    }
    const snapshot = qr;
    const image = snapshot ? await QRCode.toDataURL(snapshot, { width: 320, margin: 4 }) : '';
    if (finished || snapshot !== qr) {
      res.writeHead(409, headers);
      res.end('Pairing changed. Refresh the page.');
      return true;
    }
    const activeCode = code && now() - issued < 120000;
    const status = stopped ? 'Pairing stopped. Check private Render logs.' :
      limited ? 'Phone code requests paused by WhatsApp.' :
      blocked || attempts >= 3 ? 'No more phone code attempts in this session.' : 'Waiting for a phone code.';
    res.writeHead(200, { ...headers, 'Content-Type':'text/html; charset=utf-8' });
    res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
      (stopped ? '' : '<meta http-equiv="refresh" content="8">') +
      '<title>Wabot pairing</title><h1>Link your bot phone</h1>' +
      '<p>WhatsApp → Linked devices → Link a device</p>' +
      (image ? '<img alt="WhatsApp linking QR" src="' + image + '">' : '<p>Waiting for QR.</p>') +
      (activeCode ? '<p>Or choose “Link with phone number instead”</p><h2>' + code + '</h2>' : '<p>' + status + '</p>') +
      '<p>Keep this page private. Close it after linking.</p>');
    return true;
  }
  return { update, reconnect, serve, finish, stop() { stopped = true; clearWindow(); } };
}
