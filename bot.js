/**
 * ============================================================================
 * WHATSAPP HIGH-QUALITY RADIO, SCHEDULER & PRAYER REMINDER BOT (v3.5)
 * ============================================================================
 * Pre-Configured Numbers & Live Render Server:
 * - Live URL:     https://wabot-cuf9.onrender.com
 * - Owner Number: +91 9539601481 (Controls Queue, Binding & Schedules via DM)
 * - Bot Number:   +91 9656977828 (QR & 8-Digit Pairing Login)
 * ============================================================================
 */

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    Browsers,
    delay
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const QRCode = require('qrcode');
const yts = require('yt-search');
const ytdl = require('@distube/ytdl-core');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// ============================================================================
// CONFIGURATION
// ============================================================================
const PORT = process.env.PORT || 10000;

// Your Personal WhatsApp Number (Controls the Bot Privately via DM)
const RAW_OWNER = (process.env.OWNER_NUMBER || '919539601481').replace(/[^0-9]/g, '');
const OWNER_NUMBER = RAW_OWNER + '@s.whatsapp.net';

// Your Bot WhatsApp Number (Used for 8-Digit Cloud Pairing Code Login)
const DEFAULT_BOT_NUMBER = (process.env.BOT_NUMBER || '919656977828').replace(/[^0-9]/g, '');

// Your Live Render URL for automatic 24/7 self-pinging
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL || 'https://wabot-cuf9.onrender.com';

// Default GitHub Repo for syncing .mp3 files live without redeploying
const DEFAULT_GITHUB_REPO = process.env.GITHUB_REPO || 'https://github.com/BUSA2023/Wabot';

// HIM Pullanithazham Student Prayer Portal Configuration (Firebase Firestore + 9:00 PM Auto-Reminder)
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'prayers-9';
const PRAYER_PORTAL_APP_ID = process.env.PRAYER_PORTAL_APP_ID || 'default-app-id';
const PRAYER_PORTAL_DOMAIN = process.env.PRAYER_PORTAL_DOMAIN || 'https://swalath.madrasaa.online';
const BOT_API_SECRET = process.env.BOT_API_SECRET || ''; // Optional token check
let lastAuto9PmReminderDate = '';
let isRunning9PmCheck = false;

// Optional Permanent Session Backup String from Render Environment Variable (SESSION_DATA)
const ENV_SESSION_DATA = process.env.SESSION_DATA || '';

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');
const BOUND_GROUP_FILE = path.join(__dirname, 'bound_group.json');
const SCHEDULES_FILE = path.join(__dirname, 'schedules.json');

// In-Memory State
let requestQueue = [];
let targetGroupJid = null;
let targetGroupName = '';
let cachedGroupsList = []; // Stores numbered groups list for DM .bind <number>
let scheduledMessages = []; // Stores automatic scheduled messages
let isCheckingSchedules = false;

let nowPlaying = null;
let nowPlayingStartTime = 0;
let sendAsVoiceNote = false; // false = Stereo MP3 Player, true = Voice Note (PTT) auto-play bubble
let autoDjEnabled = true;
let antiLinkEnabled = true; // Automatically delete WhatsApp invite links in bound group
let autoDjTimer = null;
let wsKeepAliveInterval = null;
let lastPlayedAudioKey = null;
let lastPlayedJid = null;
let currentDownloadAbort = null;
let latestAudioBuffer = null;

// Connection & Anti-Race Lock State
let activeSock = null;
let currentSocketId = 0;
let isConnected = false;
let isConnecting = false;
let authMode = 'qr'; // 'qr' or 'pair'
let pairingPhoneNumber = DEFAULT_BOT_NUMBER;
let latestPairingCode = null;
let latestQrDataUrl = null;
let botConnectionStatus = 'Initializing WhatsApp Socket...';
let lastPairRequestTime = 0;
let ignoreEnvSession = false; // Prevents old Render SESSION_DATA from blocking fresh QR/Pairing

// ============================================================================
// HTTP JSON & FIREBASE PERSISTENCE HELPERS (SURVIVES RENDER RESTARTS)
// ============================================================================
function fetchJsonUrl(url, options = {}) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, options, (res) => {
            let raw = '';
            res.on('data', chunk => raw += chunk);
            res.on('end', () => {
                try {
                    resolve({ statusCode: res.statusCode, data: raw ? JSON.parse(raw) : {} });
                } catch (e) {
                    resolve({ statusCode: res.statusCode, data: {} });
                }
            });
        });
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

function getBotConfigFirestoreUrl() {
    return `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/artifacts/${PRAYER_PORTAL_APP_ID}/public/data/global_settings/wabot_config`;
}

// Save bound group + scheduled messages to both local disk and Firebase Firestore
async function persistBotConfigToCloud() {
    try {
        fs.writeFileSync(BOUND_GROUP_FILE, JSON.stringify({ groupJid: targetGroupJid, groupName: targetGroupName }), 'utf-8');
        fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(scheduledMessages, null, 2), 'utf-8');
    } catch (e) {}

    try {
        const url = getBotConfigFirestoreUrl();
        const payload = {
            fields: {
                targetGroupJid: { stringValue: targetGroupJid || '' },
                targetGroupName: { stringValue: targetGroupName || '' },
                schedulesJson: { stringValue: JSON.stringify(scheduledMessages) },
                updatedAt: { stringValue: new Date().toISOString() }
            }
        };
        await fetchJsonUrl(url, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
    } catch (e) {
        console.error('⚠️ Could not sync bot config to Firestore:', e.message);
    }
}

// Load bound group + scheduled messages from local files first, then Firebase Firestore
async function loadBotConfigFromDiskAndCloud() {
    // 1. Load local fallback
    try {
        if (process.env.TARGET_GROUP_JID) {
            targetGroupJid = process.env.TARGET_GROUP_JID.trim();
        } else if (fs.existsSync(BOUND_GROUP_FILE)) {
            const data = JSON.parse(fs.readFileSync(BOUND_GROUP_FILE, 'utf-8'));
            if (data && data.groupJid) {
                targetGroupJid = data.groupJid;
                targetGroupName = data.groupName || '';
            }
        }
        if (fs.existsSync(SCHEDULES_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf-8'));
            if (Array.isArray(parsed)) scheduledMessages = parsed;
        }
    } catch (e) {}

    // 2. Load persistent config from Firestore (overrides empty local state after Render restart)
    try {
        const res = await fetchJsonUrl(getBotConfigFirestoreUrl());
        if (res.statusCode === 200 && res.data && res.data.fields) {
            const f = res.data.fields;
            if (!process.env.TARGET_GROUP_JID && f.targetGroupJid?.stringValue) {
                targetGroupJid = f.targetGroupJid.stringValue;
                targetGroupName = f.targetGroupName?.stringValue || '';
            }
            if (f.schedulesJson?.stringValue) {
                const cloudSchedules = JSON.parse(f.schedulesJson.stringValue);
                if (Array.isArray(cloudSchedules)) {
                    scheduledMessages = cloudSchedules;
                }
            }
            console.log(`☁️ Loaded persistent bot config from Firestore (${scheduledMessages.length} schedule(s), bound group: ${targetGroupName || targetGroupJid || 'none'}).`);
        }
    } catch (e) {
        console.log('Cloud config load note:', e.message);
    }
}

function saveBoundGroupJid(jid, name = '') {
    targetGroupJid = jid;
    targetGroupName = name || '';
    persistBotConfigToCloud();
}

loadBotConfigFromDiskAndCloud();

// Safely wipe auth folder ONLY on explicit reset or LoggedOut (401)
function clearAuthFolder() {
    try {
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            console.log('🧹 Cleared old auth_info_baileys session folder.');
        }
    } catch (e) {
        console.error('Could not clear auth folder:', e.message);
    }
}

// Restore creds.json (or multi-file bundle) from Render Environment Variable (SESSION_DATA)
function restoreSessionFromEnv() {
    try {
        if (ignoreEnvSession) return false;
        if (!ENV_SESSION_DATA || ENV_SESSION_DATA.trim().length < 20) return false;
        if (!fs.existsSync(AUTH_DIR)) {
            fs.mkdirSync(AUTH_DIR, { recursive: true });
        }
        const credsPath = path.join(AUTH_DIR, 'creds.json');
        if (!fs.existsSync(credsPath)) {
            const decoded = Buffer.from(ENV_SESSION_DATA.trim(), 'base64').toString('utf-8');
            const parsed = JSON.parse(decoded);

            if (parsed && parsed.__isMultiFileBundle && parsed.files) {
                for (const [fileName, fileContent] of Object.entries(parsed.files)) {
                    fs.writeFileSync(path.join(AUTH_DIR, fileName), fileContent, 'utf-8');
                }
                console.log('🛡️ Restored full WhatsApp multi-file session bundle from SESSION_DATA!');
            } else {
                fs.writeFileSync(credsPath, decoded, 'utf-8');
                console.log('🛡️ Restored WhatsApp creds.json from SESSION_DATA environment variable!');
            }
            return true;
        }
    } catch (err) {
        console.error('⚠️ Could not restore SESSION_DATA from environment:', err.message);
    }
    return false;
}

// Export creds.json + pre-keys as a Base64 bundle so Signal decryption never stalls after redeploy
function getSessionBackupString() {
    try {
        const credsPath = path.join(AUTH_DIR, 'creds.json');
        if (fs.existsSync(credsPath)) {
            const allFiles = fs.readdirSync(AUTH_DIR);
            const filesMap = {};
            for (const file of allFiles) {
                if (file === 'creds.json' || file.startsWith('pre-key-') || file.startsWith('app-state-sync-key-')) {
                    const fullPath = path.join(AUTH_DIR, file);
                    if (fs.statSync(fullPath).isFile()) {
                        filesMap[file] = fs.readFileSync(fullPath, 'utf-8');
                    }
                }
            }
            const bundle = JSON.stringify({ __isMultiFileBundle: true, files: filesMap });
            return Buffer.from(bundle, 'utf-8').toString('base64');
        }
    } catch (e) {}
    return null;
}

// ============================================================================
// SCHEDULED MESSAGES PARSER & 24/7 IST ENGINE
// ============================================================================
const VALID_WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_ALIASES = {
    sunday: 'sun', sun: 'sun',
    monday: 'mon', mon: 'mon',
    tuesday: 'tue', tue: 'tue', tues: 'tue',
    wednesday: 'wed', wed: 'wed',
    thursday: 'thu', thu: 'thu', thur: 'thu', thurs: 'thu',
    friday: 'fri', fri: 'fri',
    saturday: 'sat', sat: 'sat'
};

// Parse days string: "daily", "mon", "mon,wed,fri", or specific date "2026-12-05"
function parseScheduleDays(rawDays) {
    const clean = String(rawDays || '').trim().toLowerCase();
    if (!clean) return null;

    if (clean === 'daily' || clean === 'everyday' || clean === 'all') {
        return { type: 'days', days: [...VALID_WEEKDAYS], label: 'Daily' };
    }

    // Specific date YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
        return { type: 'date', date: clean, label: clean };
    }

    const parts = clean.split(',').map(s => s.trim()).filter(Boolean);
    const parsedDays = [];
    for (const part of parts) {
        if (!DAY_ALIASES[part]) return null;
        const normalized = DAY_ALIASES[part];
        if (!parsedDays.includes(normalized)) parsedDays.push(normalized);
    }
    if (parsedDays.length === 0) return null;

    return {
        type: 'days',
        days: parsedDays,
        label: parsedDays.map(d => d.charAt(0).toUpperCase() + d.slice(1)).join(', ')
    };
}

// Parse time string: "21:00", "07:30", "9:00pm", "7:30am", "9pm"
function parseScheduleTime(rawTime) {
    const clean = String(rawTime || '').trim().toLowerCase();
    const match = clean.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)?$/);
    if (!match) return null;

    let h = parseInt(match[1], 10);
    const m = match[2] ? parseInt(match[2], 10) : 0;
    const period = match[3] || '';

    if (m < 0 || m > 59) return null;
    if (period) {
        if (h < 1 || h > 12) return null;
        if (period === 'pm' && h !== 12) h += 12;
        if (period === 'am' && h === 12) h = 0;
    } else {
        if (h < 0 || h > 23) return null;
    }

    const hhmm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    const displayPeriod = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    const display = `${h12}:${String(m).padStart(2, '0')} ${displayPeriod}`;
    return { hhmm, display };
}

function getKeralaISTNow() {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(new Date());
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    let hour = parseInt(map.hour, 10);
    if (hour === 24) hour = 0;
    const minute = parseInt(map.minute, 10);
    const dateStr = `${map.year}-${map.month}-${map.day}`;
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const weekday = (map.weekday || '').toLowerCase().slice(0, 3); // sun, mon, tue...
    const period = hour >= 12 ? 'PM' : 'AM';
    const hr12 = hour % 12 === 0 ? 12 : hour % 12;
    const timeLabel = `${hr12}:${String(minute).padStart(2, '0')} ${period}`;
    return { dateStr, hour, minute, hhmm, weekday, timeLabel };
}

// Check every 30 seconds if any scheduled message matches current Kerala IST day & time
async function checkAndSendScheduledMessages() {
    if (!activeSock || !isConnected || isCheckingSchedules || scheduledMessages.length === 0) return;
    isCheckingSchedules = true;

    try {
        const ist = getKeralaISTNow();
        const runKey = `${ist.dateStr}_${ist.hhmm}`;
        let updatedAny = false;

        for (const sched of scheduledMessages) {
            if (!sched.enabled || sched.lastSentKey === runKey) continue;
            if (sched.time !== ist.hhmm) continue;

            const dayMatches = sched.dayType === 'date'
                ? sched.date === ist.dateStr
                : Array.isArray(sched.days) && sched.days.includes(ist.weekday);

            if (!dayMatches) continue;

            const destination = sched.targetJid || targetGroupJid;
            if (!destination) continue;

            try {
                await activeSock.sendMessage(destination, { text: sched.message });
                sched.lastSentKey = runKey;
                // Disable one-time date schedules automatically after sending
                if (sched.dayType === 'date') sched.enabled = false;
                updatedAny = true;
                console.log(`⏰ [Auto-Scheduler] Sent scheduled message to ${sched.targetName || destination} at ${ist.timeLabel} IST`);
                await delay(1000);
            } catch (sendErr) {
                console.error(`❌ [Auto-Scheduler] Failed to send to ${destination}:`, sendErr.message);
            }
        }

        if (updatedAny) {
            await persistBotConfigToCloud();
        }
    } finally {
        isCheckingSchedules = false;
    }
}

setInterval(checkAndSendScheduledMessages, 30 * 1000);

// ============================================================================
// 1. EXPRESS WEB DASHBOARD (UNIFIED QR + 8-DIGIT PAIRING CONTROLLER)
// ============================================================================
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Enable CORS so HIM Pullanithazham Prayer Portal (swalath.madrasaa.online) can call this bot directly
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }
    next();
});

// Direct WhatsApp Message Webhook for HIM Pullanithazham Student Prayer Portal
app.post('/send-reminder', async (req, res) => {
    try {
        if (!activeSock || !isConnected) {
            return res.status(503).json({ ok: false, error: 'WhatsApp Bot is not connected yet' });
        }

        if (BOT_API_SECRET) {
            const authHeader = req.headers.authorization || '';
            const token = authHeader.replace(/^Bearer\s+/i, '').trim() || req.body.token || '';
            if (token !== BOT_API_SECRET) {
                return res.status(401).json({ ok: false, error: 'Invalid Bot API token' });
            }
        }

        const rawPhone = String(req.body.phone || req.body.to || req.body.chatId || '').replace(/[^0-9]/g, '');
        const messageText = String(req.body.message || req.body.body || req.body.text || '').trim();

        if (!rawPhone || rawPhone.length < 10 || !messageText) {
            return res.status(400).json({ ok: false, error: 'Missing valid phone number or message text' });
        }

        const formattedPhone = rawPhone.length === 10 ? '91' + rawPhone : rawPhone;
        const targetJid = `${formattedPhone}@s.whatsapp.net`;

        await activeSock.sendMessage(targetJid, { text: messageText });
        console.log(`✅ [Prayer Portal Bot] Sent reminder to +${formattedPhone} (${req.body.studentName || 'Student'})`);

        return res.status(200).json({
            ok: true,
            idMessage: 'WA_BOT_' + Date.now(),
            to: formattedPhone
        });
    } catch (err) {
        console.error('❌ [Prayer Portal Bot] Send error:', err.message);
        return res.status(500).json({ ok: false, error: err.message });
    }
});

// Manual endpoint to trigger the 24/7 Server-Side 9:00 PM Firestore Prayer Check
app.post('/run-9pm-check', async (req, res) => {
    try {
        const summary = await checkAndSend9PmPrayerReminders(true);
        res.status(200).json({ ok: true, ...summary });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Live JSON status endpoint for auto-updating frontend
app.get('/status', (req, res) => {
    res.json({
        isConnected,
        authMode,
        status: botConnectionStatus,
        pairingCode: latestPairingCode,
        qrDataUrl: latestQrDataUrl,
        botNumber: pairingPhoneNumber,
        ownerNumber: RAW_OWNER,
        boundGroup: targetGroupName || targetGroupJid || null,
        scheduledCount: scheduledMessages.length,
        queueLength: requestQueue.length,
        nowPlaying: nowPlaying ? nowPlaying.title : null,
        nowPlayingUrl: nowPlaying ? '/stream-current' : null,
        nowPlayingStartTime,
        hasAudioBuffer: Boolean(latestAudioBuffer),
        hasSessionBackup: Boolean(getSessionBackupString()),
        usingEnvBackup: Boolean(ENV_SESSION_DATA)
    });
});

// Serve the currently playing MP3 buffer directly for the Live Web Radio Player
app.get('/stream-current', (req, res) => {
    if (!latestAudioBuffer) {
        return res.status(404).send('No song currently loaded in memory.');
    }
    res.set({
        'Content-Type': 'audio/mpeg',
        'Content-Length': latestAudioBuffer.length,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.send(latestAudioBuffer);
});

// Direct Web Trigger for !skip and !play from the /radio page
app.post('/radio-action', async (req, res) => {
    const action = req.body.action;
    if (!activeSock || !isConnected) {
        return res.status(400).json({ ok: false, msg: 'Bot not connected to WhatsApp' });
    }
    const target = targetGroupJid || OWNER_NUMBER;
    if (action === 'skip' || action === 'play') {
        activeSock.ev.emit('messages.upsert', {
            messages: [{
                key: { remoteJid: target, fromMe: true, id: 'WEB_' + Date.now() },
                message: { conversation: action === 'skip' ? '!skip' : '!play' }
            }],
            type: 'notify'
        });
        return res.json({ ok: true });
    }
    res.json({ ok: false });
});

// Live Synchronized Web Radio Room
app.get('/radio', (req, res) => {
    res.status(200).send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>📻 Kk Live Group Voice-Chat Radio</title>
        <style>
            * { box-sizing: border-box; }
            body { font-family: system-ui, sans-serif; background: #0b141a; color: #e9edef; padding: 16px; max-width: 520px; margin: 0 auto; text-align: center; }
            .card { background: #1f2c34; border-radius: 20px; padding: 24px; border: 1px solid #2a3942; box-shadow: 0 12px 30px rgba(0,0,0,0.5); margin-top: 12px; }
            .disc { width: 88px; height: 88px; border-radius: 50%; background: linear-gradient(135deg, #00a884, #059669); display: flex; align-items: center; justify-content: center; font-size: 38px; margin: 0 auto 14px; animation: spin 5s linear infinite; }
            @keyframes spin { 100% { transform: rotate(360deg); } }
            .btn { background: #00a884; color: #0b141a; font-weight: 800; padding: 15px 20px; border-radius: 12px; border: none; cursor: pointer; font-size: 15px; width: 100%; margin-top: 12px; box-shadow: 0 4px 15px rgba(0,168,132,0.3); }
            .controls { display: flex; gap: 10px; margin-top: 12px; }
            .btn-ctrl { flex: 1; background: #2a3942; color: #e9edef; font-weight: 700; padding: 11px 14px; border-radius: 10px; border: 1px solid #374852; cursor: pointer; font-size: 13px; }
            .btn-ctrl:hover { background: #374852; }
            audio { width: 100%; margin-top: 14px; border-radius: 10px; }
        </style>
    </head>
    <body>
        <div class="card">
            <div class="disc">🎧</div>
            <div style="font-size:11px; color:#00a884; font-weight:700; text-transform:uppercase; letter-spacing:1px;">Kk Group Voice-Chat Live Speaker</div>
            <h2 id="song-title" style="margin:8px 0; font-size:18px;">Waiting for song (!play)...</h2>
            <p id="sync-status" style="font-size:12px; color:#8696a0; margin:4px 0;">Tap the green button below once, then go back to your WhatsApp Voice Chat!</p>
            <button class="btn" id="unlock-btn" onclick="enableAudio()">🔊 TAP HERE TO JOIN LIVE VOICE-CHAT AUDIO</button>
            <audio id="radio-audio" controls playsinline></audio>
            <div class="controls">
                <button class="btn-ctrl" onclick="triggerAction('play')">▶️ Play Queue</button>
                <button class="btn-ctrl" onclick="triggerAction('skip')">⏭️ Skip Song</button>
            </div>
        </div>
        <script>
            let lastStartTime = 0;
            let audioUnlocked = false;
            const audioEl = document.getElementById('radio-audio');
            const unlockBtn = document.getElementById('unlock-btn');
            const syncStatus = document.getElementById('sync-status');

            function enableAudio() {
                audioUnlocked = true;
                unlockBtn.textContent = '✅ LIVE VOICE-CHAT AUDIO ACTIVE';
                unlockBtn.style.background = '#059669';
                unlockBtn.style.color = '#ffffff';
                if (lastStartTime > 0) {
                    const elapsedSec = Math.max(0, Math.floor((Date.now() - lastStartTime) / 1000));
                    audioEl.src = '/stream-current?t=' + lastStartTime;
                    audioEl.currentTime = elapsedSec;
                }
                audioEl.play().catch(() => {});
            }

            async function triggerAction(action) {
                enableAudio();
                syncStatus.textContent = '⏳ Sending ' + action.toUpperCase() + ' command to bot...';
                await fetch('/radio-action', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action })
                });
            }

            async function syncRadio() {
                try {
                    const res = await fetch('/status');
                    const data = await res.json();
                    const titleEl = document.getElementById('song-title');
                    if (data.nowPlaying && data.hasAudioBuffer) {
                        titleEl.textContent = '🎵 ' + data.nowPlaying;
                        if (data.nowPlayingStartTime !== lastStartTime) {
                            lastStartTime = data.nowPlayingStartTime;
                            const elapsedSec = Math.max(0, Math.floor((Date.now() - lastStartTime) / 1000));
                            audioEl.src = '/stream-current?t=' + lastStartTime;
                            audioEl.onloadedmetadata = () => {
                                if (elapsedSec < audioEl.duration - 2) audioEl.currentTime = elapsedSec;
                            };
                            if (audioUnlocked) audioEl.play().catch(() => {});
                        }
                        syncStatus.textContent = '🟢 Live Synced • ' + data.queueLength + ' song(s) in queue';
                    } else {
                        titleEl.textContent = 'No song playing right now';
                        syncStatus.textContent = 'Tap "Play Queue" above or send !play in WhatsApp!';
                    }
                } catch (e) {}
            }
            setInterval(syncRadio, 2000);
            syncRadio();
        </script>
    </body>
    </html>
    `);
});

// Endpoint to get the Base64 SESSION_DATA backup string for Render Environment Variables
app.get('/backup', (req, res) => {
    const backupStr = getSessionBackupString();
    if (!backupStr) {
        return res.status(404).send('No active session found yet. Please connect your WhatsApp first, then refresh this page.');
    }
    res.status(200).send(`
    <!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Permanent Session Backup (SESSION_DATA)</title>
        <style>
            body { font-family: system-ui, sans-serif; background: #0b141a; color: #e9edef; padding: 20px; max-width: 680px; margin: 0 auto; }
            .card { background: #1f2c34; border-radius: 16px; padding: 24px; border: 1px solid #2a3942; }
            textarea { width: 100%; height: 150px; background: #111b21; color: #00a884; border: 1px solid #00a884; border-radius: 10px; padding: 12px; font-family: monospace; font-size: 12px; margin: 12px 0; }
            .btn { display: inline-block; background: #00a884; color: #0b141a; font-weight: 700; text-decoration: none; padding: 12px 20px; border-radius: 10px; border: none; cursor: pointer; }
        </style>
    </head>
    <body>
        <div class="card">
            <h2 style="margin-top:0; color:#00a884;">🛡️ Make Your Connection 100% Permanent</h2>
            <p style="font-size:14px; color:#d1d7db; line-height:1.6;">Copy the key below and save it as <code>SESSION_DATA</code> in your Render Environment tab.</p>
            <textarea id="backup-box" readonly>${backupStr}</textarea>
            <div style="display:flex; gap:10px; flex-wrap:wrap;">
                <button class="btn" onclick="copyBackup()">📋 Copy SESSION_DATA Key</button>
                <a class="btn" style="background:#2a3942; color:#fff;" href="/">⬅ Back to Dashboard</a>
            </div>
            <p id="copy-msg" style="color:#00a884; font-size:13px; display:none; margin-top:10px;">✅ Copied to clipboard!</p>
        </div>
        <script>
            function copyBackup() {
                const el = document.getElementById('backup-box');
                el.select();
                document.execCommand('copy');
                document.getElementById('copy-msg').style.display = 'block';
            }
        </script>
    </body>
    </html>
    `);
});

app.get('/mode', (req, res) => {
    if (isConnected) return res.redirect('/');
    const targetMode = req.query.type === 'pair' ? 'pair' : 'qr';
    authMode = targetMode;
    if (targetMode === 'pair' && !latestPairingCode) {
        botConnectionStatus = 'Click "Generate 8-Digit Code" below when your phone is ready.';
    } else if (targetMode === 'qr') {
        botConnectionStatus = latestQrDataUrl ? 'Ready! Scan the QR Code on screen.' : 'Waiting for QR code...';
    }
    res.redirect('/');
});

app.post('/pair', async (req, res) => {
    if (isConnected) return res.redirect('/');
    const now = Date.now();
    if (now - lastPairRequestTime < 15000 && latestPairingCode && latestPairingCode !== 'ERROR - TRY AGAIN') return res.redirect('/');
    lastPairRequestTime = now;

    const customPhone = (req.body.phone || req.query.phone || DEFAULT_BOT_NUMBER).replace(/[^0-9]/g, '');
    if (customPhone.length >= 10) pairingPhoneNumber = customPhone;

    ignoreEnvSession = true;
    authMode = 'pair';
    latestPairingCode = 'GENERATING...';
    latestQrDataUrl = null;
    botConnectionStatus = `Generating fresh 8-digit pairing code for +${pairingPhoneNumber}...`;
    clearAuthFolder();
    await startRadioBot(true);
    res.redirect('/');
});

app.get('/pair', async (req, res) => {
    if (isConnected) return res.redirect('/');
    const now = Date.now();
    if (now - lastPairRequestTime < 15000 && latestPairingCode && latestPairingCode !== 'ERROR - TRY AGAIN') {
        authMode = 'pair';
        return res.redirect('/');
    }
    lastPairRequestTime = now;

    const customPhone = (req.query.phone || DEFAULT_BOT_NUMBER).replace(/[^0-9]/g, '');
    if (customPhone.length >= 10) pairingPhoneNumber = customPhone;

    ignoreEnvSession = true;
    authMode = 'pair';
    latestPairingCode = 'GENERATING...';
    latestQrDataUrl = null;
    botConnectionStatus = `Generating fresh 8-digit pairing code for +${pairingPhoneNumber}...`;
    clearAuthFolder();
    await startRadioBot(true);
    res.redirect('/');
});

app.get('/qr-mode', async (req, res) => {
    if (isConnected) return res.redirect('/');
    authMode = 'qr';
    if (!latestQrDataUrl) {
        ignoreEnvSession = true;
        latestPairingCode = null;
        botConnectionStatus = 'Generating fresh QR code...';
        clearAuthFolder();
        await startRadioBot(true);
    }
    res.redirect('/');
});

app.get('/reset', async (req, res) => {
    isConnected = false;
    ignoreEnvSession = true;
    lastPairRequestTime = 0;
    latestPairingCode = null;
    latestQrDataUrl = null;
    authMode = 'qr';
    botConnectionStatus = 'Session wiped. Generating fresh QR code...';
    clearAuthFolder();
    await startRadioBot(true);
    res.redirect('/');
});

// Main Live Pairing & Status Dashboard
app.get('/', (req, res) => {
    res.status(200).send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>WA RadioBot & Scheduler Hub (v3.5)</title>
        <style>
            * { box-sizing: border-box; }
            body { font-family: system-ui, -apple-system, sans-serif; background: #0b141a; color: #e9edef; padding: 20px; max-width: 680px; margin: 0 auto; }
            .card { background: #1f2c34; border-radius: 16px; padding: 24px; margin-bottom: 18px; border: 1px solid #2a3942; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
            .badge { display: inline-block; padding: 4px 10px; border-radius: 99px; font-size: 12px; font-weight: 700; background: #00a88422; color: #00a884; border: 1px solid #00a88455; }
            .code-box { font-size: 32px; font-weight: 800; letter-spacing: 5px; color: #00a884; background: #111b21; padding: 18px; border-radius: 12px; text-align: center; margin: 16px 0; border: 2px dashed #00a884; font-family: monospace; }
            .qr-box { background: #ffffff; padding: 16px; border-radius: 16px; display: inline-block; margin: 14px auto; }
            .btn { display: inline-block; background: #00a884; color: #0b141a; font-weight: 700; text-decoration: none; padding: 12px 20px; border-radius: 10px; border: none; cursor: pointer; font-size: 14px; transition: 0.2s; }
            .btn:hover { background: #06cf9c; }
            .btn-secondary { background: #2a3942; color: #e9edef; }
            .btn-danger { background: #ef444422; color: #f87171; border: 1px solid #ef444455; }
            .tabs { display: flex; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; }
            input { background: #111b21; border: 1px solid #2a3942; color: #fff; padding: 11px 14px; border-radius: 10px; font-size: 14px; width: 220px; }
            code { background: #111b21; padding: 3px 6px; border-radius: 5px; color: #53bdeb; }
        </style>
    </head>
    <body>
        <div class="card">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
                <h2 style="margin:0;">📻 WA Bot v3.5 (Radio + Scheduler)</h2>
                <span class="badge" id="conn-badge">Checking...</span>
            </div>
            <p style="color:#8696a0; font-size:14px; margin-top:8px;">
                <strong>Status:</strong> <span id="status-text" style="color:#00a884; font-weight:bold;">${botConnectionStatus}</span><br>
                <strong>Owner DM:</strong> +${RAW_OWNER} &bull; <strong>Bot Line:</strong> +<span id="bot-num">${pairingPhoneNumber}</span>
            </p>
            <hr style="border-color:#2a3942; margin: 18px 0;">

            <div id="connected-view" style="display:none; text-align:center; padding:10px 0;">
                <h3 style="color:#00a884; font-size:22px; margin-bottom:8px;">✅ WhatsApp Bot is Linked & Online 24/7!</h3>
                <p style="font-size:14px; color:#d1d7db;">Send <code>.groups</code> then <code>.bind 1</code> in DM to bind a group, and <code>.schedule daily 07:00 Assalamu Alaikum!</code> to automate messages.</p>
                <div style="margin-top:16px; display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
                    <a class="btn" href="/backup">🔐 Get SESSION_DATA Key</a>
                    <a class="btn btn-danger" href="/reset">🔌 Disconnect / Relink</a>
                </div>
            </div>

            <div id="login-view">
                <div class="tabs">
                    <a class="btn ${authMode === 'qr' ? '' : 'btn-secondary'}" href="/mode?type=qr">📷 Scan QR Code</a>
                    <a class="btn ${authMode === 'pair' ? '' : 'btn-secondary'}" href="/mode?type=pair">🔢 8-Digit Pairing Code</a>
                </div>
                <div id="qr-section" style="display:${authMode === 'qr' ? 'block' : 'none'}; text-align:center; background:#111b21; padding:20px; border-radius:12px;">
                    <div id="qr-container"><p style="color:#00a884; padding:30px;">⏳ Waiting for QR code...</p></div>
                </div>
                <div id="pair-section" style="display:${authMode === 'pair' ? 'block' : 'none'}; background:#111b21; padding:20px; border-radius:12px;">
                    <form action="/pair" method="POST" style="display:flex; gap:10px; flex-wrap:wrap; margin:14px 0;">
                        <input type="text" name="phone" value="${pairingPhoneNumber}" required />
                        <button type="submit" class="btn">🔄 Generate 8-Digit Code</button>
                    </form>
                    <div class="code-box" id="pair-code-box">${latestPairingCode || 'CLICK GENERATE ABOVE'}</div>
                </div>
                <div style="margin-top:16px; display:flex; justify-content:space-between; align-items:center;">
                    <span style="font-size:12px; color:#8696a0;">QR or code not loading?</span>
                    <a class="btn btn-danger" style="padding:8px 14px; font-size:12px;" href="/reset">🧹 Hard Reset & Fresh QR</a>
                </div>
            </div>
        </div>
        <script>
            async function pollStatus() {
                try {
                    const res = await fetch('/status');
                    const data = await res.json();
                    document.getElementById('status-text').textContent = data.status;
                    document.getElementById('bot-num').textContent = data.botNumber;
                    const badge = document.getElementById('conn-badge');
                    if (data.isConnected) {
                        badge.textContent = 'ONLINE 24/7';
                        document.getElementById('connected-view').style.display = 'block';
                        document.getElementById('login-view').style.display = 'none';
                    } else {
                        badge.textContent = data.authMode === 'pair' ? 'PAIRING MODE' : 'QR SCAN MODE';
                        document.getElementById('connected-view').style.display = 'none';
                        document.getElementById('login-view').style.display = 'block';
                        if (data.authMode === 'qr') {
                            document.getElementById('qr-section').style.display = 'block';
                            document.getElementById('pair-section').style.display = 'none';
                            if (data.qrDataUrl) {
                                document.getElementById('qr-container').innerHTML = '<div class="qr-box"><img src="' + data.qrDataUrl + '" width="260" height="260"/></div>';
                            } else {
                                document.getElementById('qr-container').innerHTML = '<p style="color:#00a884; padding:30px;">⏳ Waiting for fresh QR code... (Click Hard Reset below if stuck)</p>';
                            }
                        } else if (data.authMode === 'pair') {
                            document.getElementById('qr-section').style.display = 'none';
                            document.getElementById('pair-section').style.display = 'block';
                            document.getElementById('pair-code-box').textContent = data.pairingCode || 'CLICK GENERATE ABOVE';
                        }
                    }
                } catch (e) {}
            }
            setInterval(pollStatus, 2000);
            pollStatus();
        </script>
    </body>
    </html>
    `);
});

app.get('/qr', (req, res) => res.redirect('/mode?type=qr'));
app.get('/ping', (req, res) => res.status(200).send('PONG - RadioBot Awake 24/7'));

// Reset broken Signal message sessions (fixes Bad MAC) WITHOUT logging out WhatsApp
app.get('/heal', async (req, res) => {
    try {
        if (fs.existsSync(AUTH_DIR)) {
            const files = fs.readdirSync(AUTH_DIR);
            for (const f of files) {
                if (f.startsWith('session-') || f.startsWith('sender-key-')) {
                    fs.unlinkSync(path.join(AUTH_DIR, f));
                }
            }
        }
        if (activeSock && isConnected && typeof activeSock.assertSessions === 'function') {
            await activeSock.assertSessions([OWNER_NUMBER], true);
        }
        res.status(200).send('✅ Signal sessions refreshed! Send .menu on WhatsApp now.');
    } catch (e) {
        res.status(500).send('Heal error: ' + e.message);
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 24/7 Keep-Alive & Radio Server running on port ${PORT}`);
    console.log(`👑 Owner Number configured: +${RAW_OWNER}`);
    console.log(`🤖 Bot Number configured:   +${pairingPhoneNumber}`);

    if (RENDER_EXTERNAL_URL && RENDER_EXTERNAL_URL.startsWith('https://')) {
        setInterval(() => {
            https.get(`${RENDER_EXTERNAL_URL.replace(/\/+$/, '')}/ping`, (res) => {
                console.log(`⚡ 24/7 Self-Ping Status: ${res.statusCode}`);
            }).on('error', () => {});
        }, 4 * 60 * 1000);
    }
});

// ============================================================================
// GITHUB & DIRECT MP3 DOWNLOAD HELPERS
// ============================================================================
function normalizeGitHubMp3Url(rawUrl) {
    let url = rawUrl.trim();
    if (url.includes('github.com') && url.includes('/blob/')) {
        url = url.replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/blob/', '/');
    }
    try { url = encodeURI(decodeURI(url)); } catch (e) {}
    return url;
}

function downloadDirectMp3(fileUrl, destPath) {
    return new Promise((resolve, reject) => {
        const safeUrl = normalizeGitHubMp3Url(fileUrl);
        const client = safeUrl.startsWith('https') ? https : http;
        const req = client.get(safeUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': '*/*' }
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                return downloadDirectMp3(res.headers.location, destPath).then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) return reject(new Error(`HTTP Status ${res.statusCode}`));
            const fileStream = fs.createWriteStream(destPath);
            res.pipe(fileStream);
            fileStream.on('finish', () => {
                fileStream.close(() => {
                    try {
                        if (fs.statSync(destPath).size < 1024) return reject(new Error('Downloaded file too small'));
                        resolve(destPath);
                    } catch (e) { reject(e); }
                });
            });
            fileStream.on('error', (err) => {
                if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
                reject(err);
            });
        });
        req.on('error', reject);
        req.setTimeout(60000, () => { req.destroy(); reject(new Error('Download timeout (60s)')); });
    });
}

function fetchGitHubRepoMp3s(repoUrl) {
    return new Promise((resolve, reject) => {
        try {
            const cleaned = repoUrl.trim().replace(/\/+$/, '');
            const match = cleaned.match(/github\.com\/([^/]+)\/([^/]+)(?:\/tree\/([^/]+)(?:\/(.*))?)?/i);
            if (!match) return reject(new Error('Invalid GitHub repository URL.'));
            const owner = match[1], repo = match[2].replace(/\.git$/i, ''), branch = match[3] || '', subPath = match[4] || '';
            const apiPath = `/repos/${owner}/${repo}/contents/${subPath}${branch ? `?ref=${branch}` : ''}`;

            https.get({
                hostname: 'api.github.com',
                path: apiPath,
                headers: { 'User-Agent': 'WA-RadioBot-v3.5', 'Accept': 'application/vnd.github.v3+json' }
            }, (res) => {
                let rawData = '';
                res.on('data', chunk => rawData += chunk);
                res.on('end', () => {
                    try {
                        if (res.statusCode !== 200) return reject(new Error(`GitHub API status ${res.statusCode}`));
                        const items = JSON.parse(rawData);
                        const list = Array.isArray(items) ? items : [items];
                        const mp3Files = list
                            .filter(item => item.type === 'file' && /\.(mp3|m4a|ogg|wav)$/i.test(item.name) && item.download_url)
                            .map(item => ({
                                title: decodeURIComponent(item.name.replace(/\.(mp3|m4a|ogg|wav)$/i, '').replace(/[-_]/g, ' ')),
                                url: item.download_url,
                                duration: 'HQ Direct MP3',
                                author: `${owner}/${repo}`,
                                isDirectMp3: true
                            }));
                        resolve(mp3Files);
                    } catch (e) { reject(e); }
                });
            }).on('error', reject);
        } catch (err) { reject(err); }
    });
}

// ============================================================================
// 1B. 24/7 SERVER-SIDE 9:00 PM IST FIRESTORE PRAYER REMINDER ENGINE
// ============================================================================
async function checkAndSend9PmPrayerReminders(forceManual = false) {
    if (!activeSock || !isConnected) {
        return { sentCount: 0, pendingCount: 0, note: 'Bot not connected to WhatsApp' };
    }
    if (isRunning9PmCheck) {
        return { sentCount: 0, pendingCount: 0, note: '9:00 PM check already in progress' };
    }

    isRunning9PmCheck = true;
    let sentCount = 0;
    let pendingCount = 0;

    try {
        const ist = getKeralaISTNow();
        const baseUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/artifacts/${PRAYER_PORTAL_APP_ID}/public/data`;

        const classesRes = await fetchJsonUrl(`${baseUrl}/classes`);
        const classDocs = classesRes.data?.documents || [];

        for (const clsDoc of classDocs) {
            const classId = clsDoc.name.split('/').pop();
            const className = clsDoc.fields?.name?.stringValue || classId;
            const studentsArr = clsDoc.fields?.students?.arrayValue?.values || [];
            if (studentsArr.length === 0) continue;

            const recUrl = `${baseUrl}/class_records_${classId}/${ist.dateStr}`;
            const recRes = await fetchJsonUrl(recUrl);
            const recFields = recRes.statusCode === 200 ? (recRes.data?.fields || {}) : {};

            for (let idx = 0; idx < studentsArr.length; idx++) {
                const stFields = studentsArr[idx]?.mapValue?.fields || {};
                const stName = stFields.name?.stringValue || '';
                if (!stName) continue;

                const numMatch = className.match(/\d+/);
                const prefix = numMatch ? numMatch[0] : 'S';
                const stId = (stFields.studentId?.stringValue || `HIM-${prefix}${String(idx + 1).padStart(2, '0')}`).toUpperCase();
                const phone1 = (stFields.phone1?.stringValue || '').trim();
                const phone2 = (stFields.phone2?.stringValue || '').trim();

                const stRec = recFields[stName]?.mapValue?.fields || {};
                const alreadyReminded = Boolean(stRec.remindedAt9PM?.stringValue);
                if (!forceManual && alreadyReminded) continue;

                const fullExcused = stRec.excused?.booleanValue === true;
                const openedToday = Boolean(stRec.openedAt?.stringValue);
                const prayers = ['Subh', 'Luhr', 'Asr', 'Magrib', 'Isha'];
                const missing = [];
                let doneCount = 0;

                for (const p of prayers) {
                    const pVal = stRec[p];
                    const isDone = fullExcused || (pVal && (pVal.booleanValue === true || pVal.stringValue === 'excused'));
                    if (isDone) doneCount++;
                    else missing.push(p);
                }

                if (doneCount < 5) {
                    pendingCount++;
                    const validPhones = [phone1, phone2].map(p => p.replace(/[^0-9]/g, '')).filter(p => p.length >= 10);
                    if (validPhones.length === 0) continue;

                    const sheetUrl = `${PRAYER_PORTAL_DOMAIN}/?class=${encodeURIComponent(className)}&id=${encodeURIComponent(stId)}&name=${encodeURIComponent(stName)}&sheet=only`;
                    const statusLine = (!openedToday && doneCount === 0)
                        ? `No prayer entry has been marked on your sheet today (*0/5 prayers ticked*).`
                        : `You have only marked *${doneCount}/5 prayers* today (Pending: *${missing.join(', ')}*).`;

                    const msgText = `*HIM PULLANITHAZHAM (${className}) - 9:00 PM Prayer Reminder* 🌙\nAssalamu Alaikum *${stName}* (ID: *${stId}*),\n\n${statusLine}\n\nPlease tap your personal Prayer Sheet link below and mark your daily prayers before sleeping:\n${sheetUrl}`;

                    let deliveredAny = false;
                    for (const rawP of validPhones) {
                        const cleanP = rawP.length === 10 ? '91' + rawP : rawP;
                        try {
                            await activeSock.sendMessage(`${cleanP}@s.whatsapp.net`, { text: msgText });
                            deliveredAny = true;
                            await delay(1200);
                        } catch (sendErr) {
                            console.error(`Failed sending 9PM reminder to ${stName} (${cleanP}):`, sendErr.message);
                        }
                    }

                    if (deliveredAny) {
                        sentCount++;
                        try {
                            const updatedStFields = { ...stRec, remindedAt9PM: { stringValue: `Bot ${ist.timeLabel}` } };
                            const patchUrl = `${recUrl}?updateMask.fieldPaths=${encodeURIComponent('`' + stName + '`')}`;
                            await fetchJsonUrl(patchUrl, {
                                method: 'PATCH',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ fields: { [stName]: { mapValue: { fields: updatedStFields } } } })
                            });
                        } catch (patchErr) {}
                    }
                }
            }
        }
        console.log(`🌙 [9:00 PM Prayer Bot] Checked Firestore (${ist.dateStr}): ${pendingCount} pending, ${sentCount} reminded.`);
    } catch (err) {
        console.error('⚠️ [9:00 PM Prayer Bot] Error:', err.message);
    } finally {
        isRunning9PmCheck = false;
    }
    return { sentCount, pendingCount };
}

setInterval(() => {
    const ist = getKeralaISTNow();
    if (ist.hour === 21 && lastAuto9PmReminderDate !== ist.dateStr && isConnected) {
        lastAuto9PmReminderDate = ist.dateStr;
        checkAndSend9PmPrayerReminders(false);
    }
}, 60 * 1000);

// ============================================================================
// 2. WHATSAPP BOT CORE LOGIC
// ============================================================================
const logger = pino({ level: 'silent' });

// Lightweight retry cache required by Baileys to auto-recover from "Bad MAC" errors
const retryMap = new Map();
const msgRetryCounterCache = {
    get: (key) => retryMap.get(key),
    set: (key, val) => retryMap.set(key, val),
    del: (key) => retryMap.delete(key),
    flushAll: () => retryMap.clear()
};

// Fetch all groups the bot is currently in and refresh cachedGroupsList
async function refreshParticipatingGroups(sock) {
    const groupsObj = await sock.groupFetchAllParticipating();
    cachedGroupsList = Object.values(groupsObj || {})
        .map(g => ({ id: g.id, subject: g.subject || 'Unnamed Group' }))
        .sort((a, b) => a.subject.localeCompare(b.subject));
    return cachedGroupsList;
}

// Fetch the live WhatsApp Web client version to prevent 405 Connection Failure errors
async function getLiveWhatsAppVersion() {
    // 1. Try Baileys live WA Web fetcher first (checks isLatest because Baileys does not throw on failure)
    if (typeof fetchLatestWaWebVersion === 'function') {
        try {
            const r = await fetchLatestWaWebVersion();
            if (r && r.isLatest && Array.isArray(r.version)) {
                console.log('🌐 Using live WA Web version (fetchLatestWaWebVersion):', r.version.join('.'));
                return r.version;
            }
        } catch (e) {}
    }

    // 2. Directly read client_revision from web.whatsapp.com/sw.js
    try {
        const rev = await new Promise((resolve) => {
            const req = https.get('https://web.whatsapp.com/sw.js', {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                }
            }, (res) => {
                let data = '';
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    const match = data.match(/"client_revision":(\d+)/);
                    resolve(match ? parseInt(match[1], 10) : null);
                });
            });
            req.on('error', () => resolve(null));
            req.setTimeout(8000, () => { req.destroy(); resolve(null); });
        });
        if (rev) {
            const ver = [2, 3000, rev];
            console.log('🌐 Using live WA Web version (sw.js):', ver.join('.'));
            return ver;
        }
    } catch (e) {}

    // 3. Try fetchLatestBaileysVersion if isLatest is true
    if (typeof fetchLatestBaileysVersion === 'function') {
        try {
            const r = await fetchLatestBaileysVersion();
            if (r && r.isLatest && Array.isArray(r.version)) {
                console.log('🌐 Using Baileys repo version:', r.version.join('.'));
                return r.version;
            }
        } catch (e) {}
    }

    // 4. Current late-2026 fallback version
    const fallback = [2, 3000, 1056109635];
    console.log('🌐 Using fallback WA Web version:', fallback.join('.'));
    return fallback;
}

async function startRadioBot(forceRestart = false) {
    if (isConnecting && !forceRestart) return;
    isConnecting = true;

    const mySocketId = ++currentSocketId;
    let pairingRequestedForThisSocket = false;

    try {
        if (wsKeepAliveInterval) { clearInterval(wsKeepAliveInterval); wsKeepAliveInterval = null; }
        if (activeSock) {
            try { activeSock.ev.removeAllListeners(); activeSock.ws.close(); } catch (e) {}
            activeSock = null;
        }

        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        restoreSessionFromEnv();

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

        const version = await getLiveWhatsAppVersion();

        const sock = makeWASocket({
            version,
            logger,
            auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
            msgRetryCounterCache,
            browser: typeof Browsers.macOS === 'function' ? Browsers.macOS('Chrome') : ['Mac OS', 'Chrome', '14.4.1'],
            markOnlineOnConnect: true,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            shouldIgnoreJid: (jid) => !jid || jid.endsWith('@newsletter') || jid === 'status@broadcast' || jid.endsWith('@broadcast'),
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 20000,
            retryRequestDelayMs: 1000,
            maxMsgRetryCount: 5,
            getMessage: async () => ({ conversation: 'WA RadioBot' })
        });

        activeSock = sock;
        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            if (mySocketId !== currentSocketId) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !sock.authState.creds.registered) {
                if (authMode === 'qr') {
                    try {
                        latestQrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 280 });
                        botConnectionStatus = 'Ready! Scan the QR Code on screen.';
                        console.log('📷 New QR Code generated and ready at /');
                    } catch (qrErr) {
                        console.error('QR generation error:', qrErr.message);
                    }
                } else if (authMode === 'pair' && !pairingRequestedForThisSocket) {
                    pairingRequestedForThisSocket = true;
                    try {
                        await delay(1500);
                        if (mySocketId !== currentSocketId || sock.authState.creds.registered) return;
                        const cleanNum = pairingPhoneNumber.replace(/[^0-9]/g, '');
                        const code = await sock.requestPairingCode(cleanNum);
                        latestPairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
                        botConnectionStatus = `Enter code ${latestPairingCode} on WhatsApp (+${cleanNum})`;
                        console.log(`🔑 8-DIGIT PAIRING CODE FOR +${cleanNum}: ${latestPairingCode}`);
                    } catch (pairErr) {
                        console.error('Pairing code error:', pairErr.message);
                        latestPairingCode = 'ERROR - TRY AGAIN';
                        botConnectionStatus = `Pairing error: ${pairErr.message}`;
                    }
                }
            }

            if (connection === 'close') {
                if (mySocketId !== currentSocketId) return;
                if (wsKeepAliveInterval) { clearInterval(wsKeepAliveInterval); wsKeepAliveInterval = null; }
                isConnected = false;
                isConnecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;

                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    ignoreEnvSession = true;
                    clearAuthFolder();
                    latestPairingCode = null;
                    latestQrDataUrl = null;
                    botConnectionStatus = 'Logged out. Generating fresh QR code...';
                    setTimeout(() => startRadioBot(false), 3000);
                } else if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
                    botConnectionStatus = 'Handshake complete! Finalizing login...';
                    setTimeout(() => startRadioBot(false), 1000);
                } else if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
                    botConnectionStatus = 'Syncing with new deploy instance...';
                    setTimeout(() => startRadioBot(false), 8000);
                } else {
                    const retryDelay = statusCode === 405 ? 6000 : 2500;
                    botConnectionStatus = `Auto-reconnecting session (Code ${statusCode || 'network'})...`;
                    setTimeout(() => startRadioBot(false), retryDelay);
                }
            }

            if (connection === 'open') {
                if (mySocketId !== currentSocketId) return;
                isConnected = true;
                isConnecting = false;
                latestPairingCode = 'CONNECTED ✅';
                latestQrDataUrl = null;
                botConnectionStatus = 'Connected & Streaming 24/7 ✅';
                console.log(`✅ WhatsApp Bot (+${pairingPhoneNumber}) is Connected!`);

                try {
                    if (typeof sock.uploadPreKeysToServerIfRequired === 'function') await sock.uploadPreKeysToServerIfRequired();
                    else if (typeof sock.uploadPreKeys === 'function') await sock.uploadPreKeys();
                    // Force fresh Signal session with Owner DM so post-redeploy commands decrypt cleanly
                    if (typeof sock.assertSessions === 'function') {
                        await sock.assertSessions([OWNER_NUMBER], true);
                    }
                } catch (e) {}

                if (requestQueue.length === 0 && DEFAULT_GITHUB_REPO) {
                    fetchGitHubRepoMp3s(DEFAULT_GITHUB_REPO)
                        .then((tracks) => { if (tracks?.length > 0 && requestQueue.length === 0) requestQueue.push(...tracks); })
                        .catch(() => {});
                }

                if (wsKeepAliveInterval) clearInterval(wsKeepAliveInterval);
                wsKeepAliveInterval = setInterval(async () => {
                    if (activeSock && isConnected) {
                        try { await activeSock.sendPresenceUpdate('available'); } catch (e) {}
                    }
                }, 45000);
            }
        });

        async function broadcastNextSong(notifyJid, isSkip = false) {
            if (autoDjTimer) { clearTimeout(autoDjTimer); autoDjTimer = null; }
            if (currentDownloadAbort) { try { currentDownloadAbort(); } catch (e) {} currentDownloadAbort = null; }

            if (isSkip && lastPlayedAudioKey && lastPlayedJid) {
                try { await sock.sendMessage(lastPlayedJid, { delete: lastPlayedAudioKey }); lastPlayedAudioKey = null; } catch (e) {}
            }

            const destinationJid = targetGroupJid || notifyJid;
            if (requestQueue.length === 0) {
                nowPlaying = null;
                latestAudioBuffer = null;
                if (notifyJid) {
                    await sock.sendMessage(notifyJid, {
                        text: isSkip ? '⏭️ Skipped! 📭 Queue is now empty.' : '📭 Queue finished! Send `!add <song>` or `!sync`.'
                    });
                }
                return;
            }

            const nextSong = requestQueue.shift();
            nowPlaying = nextSong;
            nowPlayingStartTime = Date.now();

            if (notifyJid) {
                await sock.sendMessage(notifyJid, {
                    text: `${isSkip ? '⏭️ *Skipped to Next Track!*\n' : ''}🎧 *Now Broadcasting:* *${nextSong.title}*\n🔊 Live Radio: ${RENDER_EXTERNAL_URL}/radio`
                });
            }

            if (targetGroupJid && notifyJid !== targetGroupJid) {
                try {
                    await sock.sendMessage(targetGroupJid, {
                        text: `📻 *Now Playing:* *${nextSong.title}*\n🔊 Live Radio: ${RENDER_EXTERNAL_URL}/radio`
                    });
                } catch (e) {}
            }

            const tempFilePath = path.join(__dirname, `temp_${Date.now()}.mp3`);
            let isAborted = false;
            currentDownloadAbort = () => {
                isAborted = true;
                if (fs.existsSync(tempFilePath)) { try { fs.unlinkSync(tempFilePath); } catch (e) {} }
            };

            const sendAudioFileAndScheduleNext = async () => {
                if (isAborted) return;
                currentDownloadAbort = null;
                try {
                    if (!fs.existsSync(tempFilePath)) return;
                    const audioBuffer = fs.readFileSync(tempFilePath);
                    latestAudioBuffer = audioBuffer;
                    nowPlayingStartTime = Date.now();

                    const sentMsg = await sock.sendMessage(destinationJid, {
                        audio: audioBuffer,
                        mimetype: sendAsVoiceNote ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
                        ptt: sendAsVoiceNote,
                        fileName: `${nextSong.title}.mp3`
                    });

                    if (targetGroupJid && notifyJid && notifyJid !== targetGroupJid) {
                        await sock.sendMessage(notifyJid, {
                            audio: audioBuffer,
                            mimetype: sendAsVoiceNote ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
                            ptt: sendAsVoiceNote,
                            fileName: `${nextSong.title}.mp3`
                        });
                    }
                    if (sentMsg?.key) { lastPlayedAudioKey = sentMsg.key; lastPlayedJid = destinationJid; }
                } catch (sendErr) {
                    if (notifyJid) await sock.sendMessage(notifyJid, { text: `⚠️ Error delivering audio: ${sendErr.message}` });
                } finally {
                    if (fs.existsSync(tempFilePath)) { try { fs.unlinkSync(tempFilePath); } catch (e) {} }
                }

                if (autoDjEnabled && requestQueue.length > 0 && !isAborted) {
                    if (autoDjTimer) clearTimeout(autoDjTimer);
                    const parts = (nextSong.duration || '3:30').split(':').map(Number);
                    const seconds = parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1]) ? (parts[0] * 60 + parts[1]) : 210;
                    const delayMs = Math.min(Math.max(seconds * 1000, 30000), 8 * 60 * 1000);
                    autoDjTimer = setTimeout(() => {
                        if (autoDjEnabled && requestQueue.length > 0) broadcastNextSong(notifyJid || OWNER_NUMBER, false);
                    }, delayMs);
                }
            };

            try {
                if (nextSong.isDirectMp3) {
                    await downloadDirectMp3(nextSong.url, tempFilePath);
                    await sendAudioFileAndScheduleNext();
                    return;
                }
                const audioStream = ytdl(nextSong.url, { filter: 'audioonly', quality: 'highestaudio', highWaterMark: 1 << 25 });
                const writeStream = fs.createWriteStream(tempFilePath);
                currentDownloadAbort = () => {
                    isAborted = true;
                    try { audioStream.destroy(); } catch (e) {}
                    try { writeStream.destroy(); } catch (e) {}
                    if (fs.existsSync(tempFilePath)) { try { fs.unlinkSync(tempFilePath); } catch (e) {} }
                };
                audioStream.on('error', async (err) => {
                    if (isAborted) return;
                    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
                    if (notifyJid) await sock.sendMessage(notifyJid, { text: `⚠️ Could not stream *${nextSong.title}* (${err.message}).` });
                    if (requestQueue.length > 0) setTimeout(() => broadcastNextSong(notifyJid, false), 2000);
                });
                writeStream.on('finish', sendAudioFileAndScheduleNext);
                audioStream.pipe(writeStream);
            } catch (err) {
                if (isAborted) return;
                if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
                if (notifyJid) await sock.sendMessage(notifyJid, { text: `⚠️ Failed to download *${nextSong.title}*: ${err.message}` });
            }
        }

        function extractMessageText(messageObj) {
            if (!messageObj) return '';
            const inner =
                messageObj.ephemeralMessage?.message ||
                messageObj.viewOnceMessage?.message ||
                messageObj.viewOnceMessageV2?.message ||
                messageObj.documentWithCaptionMessage?.message ||
                messageObj.editedMessage?.message?.protocolMessage?.editedMessage ||
                messageObj;

            return inner.conversation || inner.extendedTextMessage?.text || inner.imageMessage?.caption || inner.videoMessage?.caption || '';
        }

        // Listen for commands (Supports both ! and . prefixes)
        sock.ev.on('messages.upsert', async ({ messages }) => {
            for (const msg of messages) {
                if (!msg || !msg.message) continue;

                const remoteJid = msg.key.remoteJid;
                if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@broadcast')) continue;

                const text = extractMessageText(msg.message).trim();
                if (!text) continue;

                const isGroup = remoteJid.endsWith('@g.us');
                const isLid = remoteJid.endsWith('@lid') || (msg.key.participant && msg.key.participant.endsWith('@lid'));
                const rawSender = isGroup ? (msg.key.participant || '') : remoteJid;
                const senderAlt = msg.key.participantAlt || msg.key.remoteJidAlt || '';

                if (msg.key.fromMe && /^(📻|🎧|⏭️|⏹️|✅|📭|⚠️|🛡️|🔓|🎙️|🗑️|⬆️|🔎|🔄|❌|📋|⏰|📅|🌙|🤖)/.test(text)) {
                    continue;
                }

                // Anti-Link & Anti-NSFW Guard (only in bound group)
                const waInviteRegex = /(https?:\/\/)?(www\.)?(chat\.whatsapp\.com|whatsapp\.com\/channel|wa\.me\/joinchat)\/[A-Za-z0-9_-]+/i;
                const adultContentRegex = /\b(porn|pornhub|xvideos|xnxx|xhamster|redtube|youporn|spankbang|brazzers|onlyfans|nsfw|xxx|sexvideo|nude|nudes|chaturbate|stripchat|erotic|camgirl|hentai)\b|(https?:\/\/[^\s]*(xxx|porn|sex|nsfw|xvideos|xnxx|pornhub|xhamster)[^\s]*)/i;

                if (isGroup && antiLinkEnabled && targetGroupJid && remoteJid === targetGroupJid) {
                    const isWaLink = waInviteRegex.test(text);
                    const isAdultContent = adultContentRegex.test(text);
                    if (isWaLink || isAdultContent) {
                        const isSenderOwner = msg.key.fromMe || rawSender.includes(RAW_OWNER) || senderAlt.includes(RAW_OWNER);
                        if (!isSenderOwner) {
                            const violationType = isAdultContent
                                ? '🔞 *Anti-NSFW Guard:* Adult/explicit links and messages are strictly prohibited in this group!'
                                : '🚫 *Anti-Link Protection:* WhatsApp group/channel invite links are not allowed in this group!';
                            try {
                                await sock.sendMessage(remoteJid, { delete: msg.key });
                                await sock.sendMessage(remoteJid, { text: violationType, mentions: rawSender ? [rawSender] : [] });
                            } catch (delErr) {}
                            continue;
                        }
                    }
                }

                if (!text.startsWith('!') && !text.startsWith('.')) continue;

                const withoutPrefix = text.slice(1).trim();
                if (!withoutPrefix) continue;

                const args = withoutPrefix.split(/\s+/);
                const cmd = '!' + args.shift().toLowerCase();
                const query = args.join(' ').trim();

                const isOwner =
                    msg.key.fromMe ||
                    rawSender.includes(RAW_OWNER) ||
                    remoteJid.includes(RAW_OWNER) ||
                    senderAlt.includes(RAW_OWNER) ||
                    (!isGroup && isLid) ||
                    !isGroup;

                try {
                    // 0. MENU / STATUS
                    if (cmd === '!alive' || cmd === '!ping' || cmd === '!help' || cmd === '!menu' || cmd === '!msnu' || cmd === '!start') {
                        const boundDisplay = targetGroupJid
                            ? `${targetGroupName ? targetGroupName + ' ' : ''}(${targetGroupJid})`
                            : 'Not bound yet (Send .groups in DM)';
                        await sock.sendMessage(remoteJid, {
                            text: `📻 *WA Bot v3.5 (Radio + Scheduler + Prayer Bot) ONLINE!* ✅\n\n` +
                                  `📌 *Bound Group:* ${boundDisplay}\n` +
                                  `⏰ *Auto-Scheduled Messages:* ${scheduledMessages.length}\n` +
                                  `🛡️ *Anti-Link Guard:* ${antiLinkEnabled ? 'ON ✅' : 'OFF ❌'}\n` +
                                  `🎵 *Songs in Queue:* ${requestQueue.length}\n\n` +
                                  `*📌 Bind Group from DM:*\n` +
                                  `• \`.groups\` (List all bot groups with numbers)\n` +
                                  `• \`.bind <number>\` (Bind group from DM, e.g. \`.bind 1\`)\n` +
                                  `• \`.unbind\` (Unbind current group)\n\n` +
                                  `*⏰ Automatic Scheduled Messages (IST):*\n` +
                                  `• \`.schedule <days> <time> <message>\`\n` +
                                  `  _Example 1:_ \`.schedule daily 07:00 Assalamu Alaikum!\`\n` +
                                  `  _Example 2:_ \`.schedule fri 11:30am Jumu'ah Mubarak!\`\n` +
                                  `  _Example 3:_ \`.schedule mon,wed,fri 20:30 Class starts soon\`\n` +
                                  `  _Example 4:_ \`.schedule 2026-12-05 09:00 Exam today\`\n` +
                                  `• \`.schedules\` (View all scheduled messages)\n` +
                                  `• \`.delschedule <number>\` (Delete a schedule)\n` +
                                  `• \`.testschedule <number>\` (Test send a schedule now)\n\n` +
                                  `*🌙 Prayer & 🎵 Radio Commands:*\n` +
                                  `• \`.remind\` | \`.antilink\` | \`.sync\` | \`.add\` | \`.play\` | \`.skip\` | \`.stop\` | \`.list\``
                        }, { quoted: msg });
                        continue;
                    }

                    // 1. LIST ALL GROUPS (FOR DM BINDING)
                    if (cmd === '!groups' || cmd === '!listgroups') {
                        if (!isOwner) continue;
                        const groups = await refreshParticipatingGroups(sock);
                        if (groups.length === 0) {
                            await sock.sendMessage(remoteJid, { text: '📭 The bot is not in any WhatsApp groups yet. Add the bot to a group first.' }, { quoted: msg });
                            continue;
                        }
                        const listText = groups.map((g, idx) => {
                            const activeMark = g.id === targetGroupJid ? ' ✅ *(BOUND)*' : '';
                            return `*${idx + 1}.* ${g.subject}${activeMark}`;
                        }).join('\n');

                        await sock.sendMessage(remoteJid, {
                            text: `📋 *Available WhatsApp Groups (${groups.length}):*\n\n${listText}\n\n👉 *To bind from DM, reply:*\n\`.bind <number>\` _(Example: \`.bind 1\`)_`
                        }, { quoted: msg });
                        continue;
                    }

                    // 2. BIND GROUP (WORKS IN BOTH DM AND INSIDE A GROUP!)
                    if (cmd === '!bind') {
                        if (!isOwner) continue;

                        // Case A: Sent inside a Group with no argument -> bind this group
                        if (isGroup && !query) {
                            let grpName = '';
                            try {
                                const meta = await sock.groupMetadata(remoteJid);
                                grpName = meta?.subject || '';
                            } catch (e) {}
                            saveBoundGroupJid(remoteJid, grpName);
                            await sock.sendMessage(remoteJid, {
                                text: `📻 *Group Bound Successfully!* ✅\n📌 *Group:* ${grpName || remoteJid}\n\nScheduled messages, Radio, and Anti-Link will now work for this group.`
                            }, { quoted: msg });
                            continue;
                        }

                        // Case B: Sent in DM (or with argument) -> bind by number, JID, or group name
                        if (!query) {
                            const groups = await refreshParticipatingGroups(sock);
                            if (groups.length === 0) {
                                await sock.sendMessage(remoteJid, { text: '📭 Bot is not in any groups yet. Add the bot to your group first.' }, { quoted: msg });
                                continue;
                            }
                            const listText = groups.map((g, idx) => `*${idx + 1}.* ${g.subject}${g.id === targetGroupJid ? ' ✅' : ''}`).join('\n');
                            await sock.sendMessage(remoteJid, {
                                text: `📋 *Select a Group to Bind from DM:*\n\n${listText}\n\n👉 Reply with \`.bind <number>\` (Example: \`.bind 1\`)`
                            }, { quoted: msg });
                            continue;
                        }

                        // Direct JID provided (e.g. .bind 120363xxxx@g.us)
                        if (query.endsWith('@g.us')) {
                            let grpName = '';
                            try {
                                const meta = await sock.groupMetadata(query);
                                grpName = meta?.subject || '';
                            } catch (e) {}
                            saveBoundGroupJid(query, grpName);
                            await sock.sendMessage(remoteJid, {
                                text: `✅ *Bound Group via DM!*\n📌 *Group:* ${grpName || query}\n🆔 \`${query}\`\n\nNow you can set automatic messages with \`.schedule daily 08:00 Your message\``
                            }, { quoted: msg });
                            continue;
                        }

                        // Refresh groups if cache is empty
                        if (cachedGroupsList.length === 0) {
                            await refreshParticipatingGroups(sock);
                        }

                        let selectedGroup = null;
                        if (/^\d+$/.test(query)) {
                            const idx = parseInt(query, 10) - 1;
                            if (idx >= 0 && idx < cachedGroupsList.length) {
                                selectedGroup = cachedGroupsList[idx];
                            }
                        } else {
                            // Search by partial group name
                            const qLower = query.toLowerCase();
                            selectedGroup = cachedGroupsList.find(g => g.subject.toLowerCase().includes(qLower));
                        }

                        if (!selectedGroup) {
                            await sock.sendMessage(remoteJid, {
                                text: `❌ Group not found for \`${query}\`. Send \`.groups\` first to see the numbered list, then send \`.bind 1\`.`
                            }, { quoted: msg });
                            continue;
                        }

                        saveBoundGroupJid(selectedGroup.id, selectedGroup.subject);
                        await sock.sendMessage(remoteJid, {
                            text: `✅ *Bound Group Successfully from DM!*\n\n📌 *Group Name:* ${selectedGroup.subject}\n🆔 *Group ID:* \`${selectedGroup.id}\`\n\n_(Saved permanently to Firebase! Now send \`.schedule daily 07:00 Assalamu Alaikum\` to schedule auto-messages.)_`
                        }, { quoted: msg });
                        continue;
                    }

                    // 3. ADD AUTOMATIC SCHEDULED MESSAGE (.schedule / .setmsg / .addmsg)
                    if (cmd === '!schedule' || cmd === '!setmsg' || cmd === '!addmsg') {
                        if (!isOwner) continue;

                        if (!targetGroupJid && !isGroup) {
                            await sock.sendMessage(remoteJid, {
                                text: `⚠️ *No Group Bound Yet!*\nFirst run \`.groups\` and \`.bind <number>\` in DM to choose which group should receive the scheduled message.`
                            }, { quoted: msg });
                            continue;
                        }

                        // Syntax: .schedule <days> <time> <message...>
                        if (args.length < 3) {
                            await sock.sendMessage(remoteJid, {
                                text: `⚠️ *Usage:* \`.schedule <days> <time> <message>\`\n\n` +
                                      `*Examples (IST Time):*\n` +
                                      `• \`.schedule daily 07:00 Assalamu Alaikum! Good Morning.\`\n` +
                                      `• \`.schedule fri 11:30am Jumu'ah Mubarak everyone!\`\n` +
                                      `• \`.schedule mon,wed,fri 20:30 Madrasa class reminder!\`\n` +
                                      `• \`.schedule 2026-12-05 09:00 Special announcement\``
                            }, { quoted: msg });
                            continue;
                        }

                        const rawDays = args[0];
                        const rawTime = args[1];
                        const messageBody = args.slice(2).join(' ').trim();

                        const parsedDays = parseScheduleDays(rawDays);
                        if (!parsedDays) {
                            await sock.sendMessage(remoteJid, {
                                text: `❌ Invalid days: \`${rawDays}\`\nUse \`daily\`, day names like \`fri\` or \`mon,wed,fri\`, or a date like \`2026-12-05\`.`
                            }, { quoted: msg });
                            continue;
                        }

                        const parsedTime = parseScheduleTime(rawTime);
                        if (!parsedTime) {
                            await sock.sendMessage(remoteJid, {
                                text: `❌ Invalid time: \`${rawTime}\`\nUse 24-hour (e.g. \`21:00\`, \`07:30\`) or 12-hour (e.g. \`9:00pm\`, \`7:30am\`).`
                            }, { quoted: msg });
                            continue;
                        }

                        const destJid = isGroup ? remoteJid : targetGroupJid;
                        const destName = isGroup ? 'This Group' : (targetGroupName || targetGroupJid);

                        const newSchedule = {
                            id: 'SCH_' + Date.now(),
                            dayType: parsedDays.type,
                            days: parsedDays.days || [],
                            date: parsedDays.date || '',
                            dayLabel: parsedDays.label,
                            time: parsedTime.hhmm,
                            timeDisplay: parsedTime.display,
                            message: messageBody,
                            targetJid: destJid,
                            targetName: destName,
                            enabled: true,
                            lastSentKey: ''
                        };

                        scheduledMessages.push(newSchedule);
                        await persistBotConfigToCloud();

                        await sock.sendMessage(remoteJid, {
                            text: `✅ *Automatic Message Scheduled (#${scheduledMessages.length})!*\n\n` +
                                  `📌 *Target Group:* ${destName}\n` +
                                  `📅 *Days:* ${newSchedule.dayLabel}\n` +
                                  `⏰ *Time (IST):* ${newSchedule.timeDisplay} (${newSchedule.time})\n` +
                                  `💬 *Message:* ${newSchedule.message}\n\n` +
                                  `_(Saved permanently to Firebase! Type \`.schedules\` to view all or \`.testschedule ${scheduledMessages.length}\` to test now.)_`
                        }, { quoted: msg });
                        continue;
                    }

                    // 4. LIST SCHEDULED MESSAGES (.schedules / .listmsg / .msgs)
                    if (cmd === '!schedules' || cmd === '!listmsg' || cmd === '!msgs') {
                        if (!isOwner) continue;
                        if (scheduledMessages.length === 0) {
                            await sock.sendMessage(remoteJid, {
                                text: `📭 *No scheduled messages set yet.*\nUse \`.schedule daily 07:00 Assalamu Alaikum!\` to add one.`
                            }, { quoted: msg });
                            continue;
                        }

                        const listText = scheduledMessages.map((s, idx) => {
                            const status = s.enabled ? '🟢 Active' : '⚪ Completed/Off';
                            return `*${idx + 1}.* [${status}] 📅 *${s.dayLabel}* at ⏰ *${s.timeDisplay}* IST\n` +
                                   `   📌 Group: ${s.targetName || s.targetJid}\n` +
                                   `   💬 "${s.message}"`;
                        }).join('\n\n');

                        await sock.sendMessage(remoteJid, {
                            text: `📅 *Automatic Scheduled Messages (${scheduledMessages.length}):*\n\n${listText}\n\n*Manage:*\n• \`.delschedule <number>\` (Delete)\n• \`.testschedule <number>\` (Send test now)`
                        }, { quoted: msg });
                        continue;
                    }

                    // 5. DELETE SCHEDULED MESSAGE (.delschedule / .delmsg / .removemsg)
                    if (cmd === '!delschedule' || cmd === '!delmsg' || cmd === '!removemsg') {
                        if (!isOwner) continue;
                        const idx = parseInt(query, 10) - 1;
                        if (isNaN(idx) || idx < 0 || idx >= scheduledMessages.length) {
                            await sock.sendMessage(remoteJid, { text: '⚠️ Invalid schedule number. Send `.schedules` first to check numbers.' }, { quoted: msg });
                            continue;
                        }
                        const removed = scheduledMessages.splice(idx, 1)[0];
                        await persistBotConfigToCloud();
                        await sock.sendMessage(remoteJid, {
                            text: `🗑️ *Deleted Schedule:*\n📅 ${removed.dayLabel} at ${removed.timeDisplay} — "${removed.message}"`
                        }, { quoted: msg });
                        continue;
                    }

                    // 6. TEST SCHEDULED MESSAGE IMMEDIATELY (.testschedule / .testmsg)
                    if (cmd === '!testschedule' || cmd === '!testmsg') {
                        if (!isOwner) continue;
                        const idx = parseInt(query, 10) - 1;
                        if (isNaN(idx) || idx < 0 || idx >= scheduledMessages.length) {
                            await sock.sendMessage(remoteJid, { text: '⚠️ Invalid schedule number. Send `.schedules` first.' }, { quoted: msg });
                            continue;
                        }
                        const sched = scheduledMessages[idx];
                        const dest = sched.targetJid || targetGroupJid;
                        if (!dest) {
                            await sock.sendMessage(remoteJid, { text: '❌ No target group set for this schedule.' }, { quoted: msg });
                            continue;
                        }
                        await sock.sendMessage(dest, { text: sched.message });
                        await sock.sendMessage(remoteJid, {
                            text: `✅ *Test Sent!* Delivered schedule #${idx + 1} to *${sched.targetName || dest}*.`
                        }, { quoted: msg });
                        continue;
                    }

                    // 7. 9:00 PM PRAYER REMINDER TRIGGER
                    if (cmd === '!remind' || cmd === '!9pm' || cmd === '!reminders') {
                        await sock.sendMessage(remoteJid, {
                            text: `🌙 *Checking HIM Pullanithazham Student Prayer Portal (${FIREBASE_PROJECT_ID})* for unmarked prayers today...`
                        }, { quoted: msg });
                        const result = await checkAndSend9PmPrayerReminders(true);
                        await sock.sendMessage(remoteJid, {
                            text: `✅ *9:00 PM Prayer Reminder Run Complete!*\n\n📋 *Students Pending:* ${result.pendingCount}\n📲 *WhatsApp Reminders Sent:* ${result.sentCount}`
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!antilink') {
                        antiLinkEnabled = !antiLinkEnabled;
                        await sock.sendMessage(remoteJid, {
                            text: `🛡️ *Anti-Link & Anti-NSFW Protection:* ${antiLinkEnabled ? '✅ ENABLED' : '⏸️ DISABLED'}`
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!unbind') {
                        saveBoundGroupJid(null, '');
                        await sock.sendMessage(remoteJid, { text: `🔓 Unbound group!` }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!vn' || cmd === '!ptt') {
                        sendAsVoiceNote = !sendAsVoiceNote;
                        await sock.sendMessage(remoteJid, {
                            text: `🎙️ *Audio Format:* ${sendAsVoiceNote ? '✅ Voice Note (PTT)' : '🎵 Stereo MP3'}`
                        }, { quoted: msg });
                        continue;
                    }

                    if (!isOwner) continue;

                    // RADIO COMMANDS
                    if (cmd === '!repo' || cmd === '!sync' || cmd === '!github') {
                        const targetRepoUrl = query || DEFAULT_GITHUB_REPO;
                        await sock.sendMessage(remoteJid, { text: `🔄 Scanning GitHub repo for \`.mp3\` tracks...` }, { quoted: msg });
                        try {
                            const mp3Tracks = await fetchGitHubRepoMp3s(targetRepoUrl);
                            if (mp3Tracks.length === 0) {
                                await sock.sendMessage(remoteJid, { text: `📭 No \`.mp3\` files found in *${targetRepoUrl}*.` }, { quoted: msg });
                                continue;
                            }
                            requestQueue.push(...mp3Tracks);
                            const previewList = mp3Tracks.slice(0, 10).map((t, i) => `${i + 1}. 🎵 ${t.title}`).join('\n');
                            await sock.sendMessage(remoteJid, {
                                text: `✅ *Synced ${mp3Tracks.length} MP3 Song(s)!*\n\n${previewList}\n\n_Type !play to start broadcasting._`
                            }, { quoted: msg });
                        } catch (repoErr) {
                            await sock.sendMessage(remoteJid, { text: `❌ GitHub error: ${repoErr.message}` }, { quoted: msg });
                        }
                        continue;
                    }

                    if (cmd === '!add') {
                        if (!query) {
                            await sock.sendMessage(remoteJid, { text: '⚠️ Usage: `!add <song name or .mp3 url>`' }, { quoted: msg });
                            continue;
                        }
                        if (/^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+(\/tree\/.*)?$/i.test(query) && !/\.(mp3|m4a|ogg|wav)(\?.*)?$/i.test(query)) {
                            const mp3Tracks = await fetchGitHubRepoMp3s(query);
                            if (mp3Tracks.length === 0) { await sock.sendMessage(remoteJid, { text: '📭 No `.mp3` files found.' }, { quoted: msg }); continue; }
                            requestQueue.push(...mp3Tracks);
                            await sock.sendMessage(remoteJid, { text: `✅ Added ${mp3Tracks.length} MP3 track(s)!` }, { quoted: msg });
                            continue;
                        }
                        const normalizedUrl = normalizeGitHubMp3Url(query);
                        if (/^https?:\/\/.+\.(mp3|m4a|ogg|wav)(\?.*)?$/i.test(normalizedUrl) || normalizedUrl.includes('raw.githubusercontent.com')) {
                            const rawFileName = normalizedUrl.split('/').pop().split('?')[0];
                            const cleanTitle = decodeURIComponent(rawFileName.replace(/\.(mp3|m4a|ogg|wav)$/i, '').replace(/[-_]/g, ' ')) || 'GitHub MP3 Track';
                            requestQueue.push({ title: cleanTitle, url: normalizedUrl, duration: 'Direct MP3', isDirectMp3: true });
                            await sock.sendMessage(remoteJid, { text: `✅ *Added MP3 (#${requestQueue.length}):* ${cleanTitle}` }, { quoted: msg });
                            continue;
                        }
                        await sock.sendMessage(remoteJid, { text: `🔎 Searching: *${query}*...` }, { quoted: msg });
                        const searchResult = await yts(query);
                        const video = searchResult.videos && searchResult.videos[0];
                        if (!video) { await sock.sendMessage(remoteJid, { text: '❌ Song not found.' }, { quoted: msg }); continue; }
                        requestQueue.push({ title: video.title, url: video.url, duration: video.timestamp || '3:30' });
                        await sock.sendMessage(remoteJid, { text: `✅ *Added (#${requestQueue.length}):* ${video.title} (${video.timestamp || '3:30'})` }, { quoted: msg });
                    }
                    else if (cmd === '!list' || cmd === '!queue') {
                        if (requestQueue.length === 0) {
                            await sock.sendMessage(remoteJid, { text: `📭 Queue is empty. Use \`!add <song>\` or \`!sync\`.` }, { quoted: msg });
                            continue;
                        }
                        const listString = requestQueue.map((s, idx) => `*${idx + 1}.* 🎵 ${s.title} (${s.duration})`).join('\n');
                        await sock.sendMessage(remoteJid, { text: `📻 *Request List:*\n\n${listString}` }, { quoted: msg });
                    }
                    else if (cmd === '!remove') {
                        const index = parseInt(query, 10) - 1;
                        if (isNaN(index) || index < 0 || index >= requestQueue.length) {
                            await sock.sendMessage(remoteJid, { text: '⚠️ Invalid song number.' }, { quoted: msg });
                            continue;
                        }
                        const removed = requestQueue.splice(index, 1)[0];
                        await sock.sendMessage(remoteJid, { text: `🗑️ Removed *${removed.title}*.` }, { quoted: msg });
                    }
                    else if (cmd === '!top') {
                        const index = parseInt(query, 10) - 1;
                        if (isNaN(index) || index <= 0 || index >= requestQueue.length) {
                            await sock.sendMessage(remoteJid, { text: '⚠️ Enter a valid song number (2 or higher).' }, { quoted: msg });
                            continue;
                        }
                        const [promoted] = requestQueue.splice(index, 1);
                        requestQueue.unshift(promoted);
                        await sock.sendMessage(remoteJid, { text: `⬆️ Moved *${promoted.title}* to #1!` }, { quoted: msg });
                    }
                    else if (cmd === '!autodj') {
                        autoDjEnabled = !autoDjEnabled;
                        await sock.sendMessage(remoteJid, { text: `📻 *Auto-DJ:* ${autoDjEnabled ? '✅ ON' : '⏸️ OFF'}` }, { quoted: msg });
                    }
                    else if (cmd === '!skip' || cmd === '!next') {
                        await broadcastNextSong(remoteJid, true);
                    }
                    else if (cmd === '!stop') {
                        if (autoDjTimer) { clearTimeout(autoDjTimer); autoDjTimer = null; }
                        if (currentDownloadAbort) { try { currentDownloadAbort(); } catch (e) {} currentDownloadAbort = null; }
                        if (lastPlayedAudioKey && lastPlayedJid) {
                            try { await sock.sendMessage(lastPlayedJid, { delete: lastPlayedAudioKey }); lastPlayedAudioKey = null; } catch (e) {}
                        }
                        nowPlaying = null;
                        await sock.sendMessage(remoteJid, { text: `⏹️ Playback stopped.` }, { quoted: msg });
                    }
                    else if (cmd === '!play' || cmd === '!playnext') {
                        if (requestQueue.length === 0 && DEFAULT_GITHUB_REPO) {
                            try {
                                const autoTracks = await fetchGitHubRepoMp3s(DEFAULT_GITHUB_REPO);
                                if (autoTracks.length > 0) requestQueue.push(...autoTracks);
                            } catch (e) {}
                        }
                        await broadcastNextSong(remoteJid, false);
                    }
                    else {
                        await sock.sendMessage(remoteJid, { text: `🤖 Unknown command \`${text}\`. Type \`.menu\` to see all commands.` }, { quoted: msg });
                    }
                } catch (err) {
                    console.error('Bot Command Error:', err);
                    await sock.sendMessage(remoteJid, { text: '⚠️ Error: ' + err.message });
                }
            }
        });
    } catch (initErr) {
        isConnecting = false;
        setTimeout(() => startRadioBot(false), 5000);
    }
}

function gracefulShutdown(signal) {
    console.log(`🛑 Received ${signal}. Closing socket cleanly...`);
    if (wsKeepAliveInterval) clearInterval(wsKeepAliveInterval);
    if (activeSock) {
        try { activeSock.ev.removeAllListeners(); activeSock.ws.close(); } catch (e) {}
    }
    process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (err) => console.error('Caught exception:', err.message));
process.on('unhandledRejection', (reason) => console.error('Unhandled rejection:', reason));

startRadioBot(false);
