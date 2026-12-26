import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { defaultReconnectPolicy, DisconnectReason } from 'baileys';
import QRCode from 'qrcode';

const page = readFileSync(new URL('./link.html', import.meta.url));
const client = readFileSync(new URL('./link.js', import.meta.url));
const headers = {
  'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY',
  'Cross-Origin-Resource-Policy':'same-origin', 'X-Robots-Tag':'noindex',
  'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};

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
  const expected = token && Buffer.from('Bearer ' + token);
  let start, phoneRequest, qrImage, nextStart = 0;
  let stage = 'idle', backend, saved = false;
  let nextCode = 0;
  let attempts = 0, epoch = 0, timer, busy = false, blocked = false, limited = false;
  let qr = '', code = '', issued = 0, finished = false, stopped = false;

  function clearWindow() {
    epoch++;
    clearTimeout(timer);
    timer = undefined;
    busy = false;
    qr = code = '';
    phoneRequest = qrImage = undefined;
  }

  function finish() {
    if (!finished) stage = 'linking';
    finished = true;
    clearWindow();
  }

  // Opening the public page or polling status must never spend a pairing attempt.
  function configure(connect, store) {
    start = connect;
    backend = store;
  }

  function stop(retry = false) {
    stopped = true;
    if (stage !== 'passkey') stage = retry && !finished ? 'expired' : 'stopped';
    nextStart = now() + 15000;
    clearWindow();
  }

  async function request(sock, auth, number) {
    if (finished || blocked || stopped || busy || timer || code || !qr || attempts >= 3 || auth.state.creds.account) return;
    const current = epoch;
    busy = true;
    attempts++;
    nextCode = now() + 60000;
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
        (blocked ? ' Phone code retries stopped.' : expected ? ' Use the QR or try again later.' : ' Retrying in ' + delay + ' seconds.'));
      if (!blocked && !expected) {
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
    if (event.passkeyRequired) {
      finish();
      stage = 'passkey';
      return;
    }
    if (event.isNewLogin || auth.state.creds.account || event.connection === 'open') finish();
    if (event.connection === 'open') {
      stage = 'saving';
      return;
    }
    if (event.connection === 'close' || event.connection === 'connecting') {
      clearWindow();
      if (stage !== 'passkey') stage = finished ? 'linking' : 'connecting';
    }
    if (event.connection === 'close' || !event.qr || finished || stopped) return;
    stage = 'qr';
    qr = event.qr;
    qrImage = undefined;
    if (code && now() - issued >= 120000) code = '';
    if (expected) {
      phoneRequest = () => request(sock, auth, number);
      return;
    }
    await request(sock, auth, number);
  }

  function recordSave(success) {
    if (stage !== 'saving') return;
    saved = success;
    stage = 'connected';
  }

  function reconnect(info) {
    if (finished || info.statusCode === DisconnectReason.restartRequired) {
      const delay = defaultReconnectPolicy(info);
      if (delay === false && stage !== 'passkey') stop();
      return delay;
    }
    // When the page controls pairing, wait for an explicit retry after expiry.
    if (expected) return false;
    clearWindow();
    if (limited || info.attempt > 2 || ![408, 428, 503].includes(info.statusCode) ||
        blocked || attempts >= 3) return false;
    const seconds = 60 * info.attempt;
    log('Pairing window closed. Reconnecting in ' + seconds + ' seconds.');
    return seconds * 1000;
  }

  async function serve(req, res) {
    if (!expected) return false;
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!req.socket.encrypted && req.headers['x-forwarded-proto'] !== 'https' && !local) return false;
    function send(status, type, body) {
      res.writeHead(status, { ...headers, 'Content-Type':type + '; charset=utf-8' });
      res.end(body);
      return true;
    }
    if (['GET','HEAD'].includes(req.method)) {
      if (req.url === '/' || req.url === '/pair') return send(200, 'text/html', page);
      if (req.url === '/link.js') return send(200, 'text/javascript', client);
    }
    const action = req.method + ' ' + req.url;
    if (!['GET /pair/status','POST /pair/start','POST /pair/code'].includes(action)) return false;
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return send(401, 'text/plain', 'Unauthorized');
    if (action === 'POST /pair/start' && start && !finished &&
        ['idle','expired'].includes(stage) && now() >= nextStart) {
      stage = 'connecting';
      stopped = false;
      void Promise.resolve().then(start).catch(() => stop());
    }
    const canRequest = () => !!phoneRequest && !code && !busy && !blocked && attempts < 3 && now() >= nextCode;
    if (action === 'POST /pair/code' && canRequest()) void phoneRequest();
    const snapshot = qr;
    if (snapshot) qrImage ??= QRCode.toDataURL(snapshot, { width: 360, margin: 4 });
    const image = snapshot ? await qrImage : undefined;
    if (snapshot !== qr) return send(409, 'text/plain', 'Refresh');
    return send(200, 'application/json', JSON.stringify({
      stage, backend, saved: stage === 'connected' && saved,
      image, code: code && now() - issued < 120000 ? code : undefined,
      canRequest: canRequest(), limited,
      wait: Math.max(0, Math.ceil((nextStart - now()) / 1000))
    }));
  }
  return { update, reconnect, serve, finish, stop, configure, recordSave };
}
