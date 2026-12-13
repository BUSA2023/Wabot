/**
 * ============================================================================
 * WHATSAPP AUTO-SCHEDULER & PRAYER REMINDER BOT (v4.1)
 * ============================================================================
 * Strict Group Policy:
 * - In the connected/bound WhatsApp group, ONLY scheduled messages are sent.
 * - Manage groups and schedules privately via Owner DM (.groups, .bind, .schedule).
 *
 * v4.1 Fixes:
 * - Normalizes Indian phone numbers (strips spaces, +, leading 0s, adds 91).
 * - Resolves valid WhatsApp JIDs via sock.onWhatsApp() with caching to avoid
 *   400 bad-request errors on unverified/LID-migrated numbers.
 * - Serializes all outgoing DM reminders through a safe queue with pacing.
 * - Adds server-side loop/spam protection on /send-reminder so a stuck
 *   frontend timer cannot hammer WhatsApp or get the bot number banned.
 * - Deduplicates students & phones in 9:00 PM Firestore checks (handles
 *   duplicate classes safely).
 * - Includes lid-mapping-* files in SESSION_DATA backups for Baileys LID support.
 *
 * Pre-Configured Numbers & Live Render Server:
 * - Live URL:     https://wabot-cuf9.onrender.com
 * - Owner Number: +91 9539601481 (Controls Binding & Schedules via DM)
 * - Bot Number:   +91 9656977828 (QR & 8-Digit Pairing Login)
 * ============================================================================
 */

const pino = require('pino');
const express = require('express');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const https = require('https');

// Local delay helper (works before Baileys ESM module is loaded)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Dynamically loaded Baileys v7 (ESM) or v6 (CJS) exports
let makeWASocket;
let useMultiFileAuthState;
let DisconnectReason;
let fetchLatestBaileysVersion;
let fetchLatestWaWebVersion;
let makeCacheableSignalKeyStore;
let Browsers;
let baileysLoaded = false;

/**
 * Loads Baileys via dynamic import() so Baileys v7 (ESM-only) works seamlessly
 * inside CommonJS bot.js on Node.js 20+. Supports both '@whiskeysockets/baileys' and 'baileys'.
 */
async function loadBaileys() {
    if (baileysLoaded) return;
    let mod;
    try {
        mod = await import('@whiskeysockets/baileys');
    } catch (e1) {
        mod = await import('baileys');
    }
    makeWASocket = mod.default?.default || mod.default || mod.makeWASocket;
    useMultiFileAuthState = mod.useMultiFileAuthState;
    DisconnectReason = mod.DisconnectReason;
    fetchLatestBaileysVersion = mod.fetchLatestBaileysVersion;
    fetchLatestWaWebVersion = mod.fetchLatestWaWebVersion;
    makeCacheableSignalKeyStore = mod.makeCacheableSignalKeyStore;
    Browsers = mod.Browsers;
    baileysLoaded = true;
}

// Read installed Baileys version directly from node_modules (bypasses ESM exports restrictions)
let INSTALLED_BAILEYS_VERSION = 'unknown';
try {
    const candidates = [
        path.join(__dirname, 'node_modules', '@whiskeysockets', 'baileys', 'package.json'),
        path.join(__dirname, 'node_modules', 'baileys', 'package.json')
    ];
    for (const pkgPath of candidates) {
        if (fs.existsSync(pkgPath)) {
            INSTALLED_BAILEYS_VERSION = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version;
            break;
        }
    }
} catch (e) {}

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
let targetGroupJid = null;
let targetGroupName = '';
let cachedGroupsList = []; // Stores numbered groups list for DM .bind <number>
let scheduledMessages = []; // Stores automatic scheduled messages
let isCheckingSchedules = false;
let wsKeepAliveInterval = null;
let activeWaWebVersion = [];

// Stores recently sent messages by ID so WhatsApp retry receipts resend the real message
const sentMessagesStore = new Map();
function rememberSentMessage(sentMsg, text) {
    const msgId = sentMsg?.key?.id;
    if (!msgId || !text) return;
    sentMessagesStore.set(msgId, { conversation: text });
    if (sentMessagesStore.size > 500) {
        const oldestKey = sentMessagesStore.keys().next().value;
        sentMessagesStore.delete(oldestKey);
    }
}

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
// PHONE NORMALIZATION, JID RESOLUTION, QUEUE & LOOP PROTECTION
// ============================================================================

/**
 * Normalizes a raw phone number into WhatsApp digits-only format (defaulting to India 91).
 * Handles spaces, dashes, +, and leading 0s (e.g. "097469 50012" -> "919746950012").
 */
function normalizeWhatsAppPhone(rawPhone) {
    let digits = String(rawPhone || '').replace(/[^0-9]/g, '');
    // Strip leading zeros (e.g., 09876543210 -> 9876543210)
    digits = digits.replace(/^0+/, '');
    if (digits.length === 10) {
        return '91' + digits;
    }
    return digits;
}

// Cache onWhatsApp() JID lookups for 6 hours to avoid excessive usync queries
const jidCache = new Map();
const JID_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Resolves a phone number to its verified WhatsApp JID using sock.onWhatsApp().
 * Falls back to <phone>@s.whatsapp.net only if onWhatsApp is unavailable.
 */
async function resolveWhatsAppJid(sock, cleanPhone) {
    const cached = jidCache.get(cleanPhone);
    if (cached && (Date.now() - cached.ts) < JID_CACHE_TTL_MS) {
        return cached;
    }

    if (typeof sock.onWhatsApp === 'function') {
        try {
            const results = await sock.onWhatsApp(cleanPhone);
            const match = Array.isArray(results) ? results[0] : null;
            if (!match || !match.exists) {
                const entry = { exists: false, jid: null, ts: Date.now() };
                jidCache.set(cleanPhone, entry);
                return entry;
            }
            const entry = {
                exists: true,
                jid: match.jid || `${cleanPhone}@s.whatsapp.net`,
                lid: match.lid || null,
                ts: Date.now()
            };
            jidCache.set(cleanPhone, entry);
            return entry;
        } catch (lookupErr) {
            // Log lookup failure and fall back to standard JID so caller sees real send error
            console.warn(`⚠️ onWhatsApp lookup failed for +${cleanPhone}:`, lookupErr.message);
        }
    }

    return { exists: true, jid: `${cleanPhone}@s.whatsapp.net`, lid: null, ts: Date.now() };
}

// Serialized send queue so concurrent /send-reminder calls never collide on the socket
let sendQueueChain = Promise.resolve();
function enqueueWhatsAppSend(taskFn) {
    const next = sendQueueChain.then(async () => {
        try {
            return await taskFn();
        } finally {
            // Pace outgoing messages safely (1.1s gap) to avoid WhatsApp rate limits
            await delay(1100);
        }
    });
    sendQueueChain = next.catch(() => {});
    return next;
}

// Server-side anti-loop protection for /send-reminder
// Prevents a looping frontend from sending the exact same reminder every few seconds
const recentSentCache = new Map(); // key: cleanPhone -> { ts, status, error }
const SUCCESS_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes cooldown after a successful send to same phone
const FAILURE_COOLDOWN_MS = 30 * 1000;     // 30 seconds cooldown after a failure to stop 8s infinite loops

/**
 * Safely sends a WhatsApp DM to a phone number with JID resolution & retry storage.
 */
async function sendWhatsAppDM(rawPhone, messageText, label = 'Student') {
    if (!activeSock || !isConnected) {
        throw new Error('WhatsApp Bot is not connected yet');
    }

    const cleanPhone = normalizeWhatsAppPhone(rawPhone);
    if (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 15) {
        throw new Error(`Invalid phone number: ${rawPhone}`);
    }

    return enqueueWhatsAppSend(async () => {
        const resolved = await resolveWhatsAppJid(activeSock, cleanPhone);
        if (!resolved.exists || !resolved.jid) {
            throw new Error(`Number +${cleanPhone} is not registered on WhatsApp`);
        }

        try {
            const sentMsg = await activeSock.sendMessage(resolved.jid, { text: messageText });
            rememberSentMessage(sentMsg, messageText);
            return { sentMsg, cleanPhone, jid: resolved.jid };
        } catch (sendErr) {
            const errMsg = sendErr?.message || String(sendErr);
            const statusCode = sendErr?.output?.statusCode || sendErr?.data || '';
            console.error(
                `❌ [Send DM Failed] ${label} (+${cleanPhone} -> ${resolved.jid}) | ` +
                `Error: ${errMsg} (code=${statusCode}) | Baileys=${INSTALLED_BAILEYS_VERSION} | WAWeb=${activeWaWebVersion.join('.')}`
            );

            // If Baileys threw 400 bad-request, provide an actionable diagnostic message
            if (errMsg.includes('bad-request') || statusCode === 400) {
                throw new Error(
                    `WhatsApp bad-request (400) for +${cleanPhone}. ` +
                    `Update @whiskeysockets/baileys in package.json to latest and visit /reset to relink if this persists.`
                );
            }
            throw sendErr;
        }
    });
}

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
        jidCache.clear();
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

// Export creds.json + pre-keys + app-state + lid-mapping as a Base64 bundle
function getSessionBackupString() {
    try {
        const credsPath = path.join(AUTH_DIR, 'creds.json');
        if (fs.existsSync(credsPath)) {
            const allFiles = fs.readdirSync(AUTH_DIR);
            const filesMap = {};
            for (const file of allFiles) {
                if (
                    file === 'creds.json' ||
                    file.startsWith('pre-key-') ||
                    file.startsWith('app-state-sync-key-') ||
                    file.startsWith('lid-mapping-')
                ) {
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

function parseScheduleDays(rawDays) {
    const clean = String(rawDays || '').trim().toLowerCase();
    if (!clean) return null;

    if (clean === 'daily' || clean === 'everyday' || clean === 'all') {
        return { type: 'days', days: [...VALID_WEEKDAYS], label: 'Daily' };
    }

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
    const weekday = (map.weekday || '').toLowerCase().slice(0, 3);
    const period = hour >= 12 ? 'PM' : 'AM';
    const hr12 = hour % 12 === 0 ? 12 : hour % 12;
    const timeLabel = `${hr12}:${String(minute).padStart(2, '0')} ${period}`;
    return { dateStr, hour, minute, hhmm, weekday, timeLabel };
}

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
                const sentMsg = await activeSock.sendMessage(destination, { text: sched.message });
                rememberSentMessage(sentMsg, sched.message);
                sched.lastSentKey = runKey;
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

// Direct WhatsApp Message Webhook for HIM Pullanithazham Student Prayer Portal (Individual DMs only)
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

        const rawPhone = req.body.phone || req.body.to || req.body.chatId || '';
        const messageText = String(req.body.message || req.body.body || req.body.text || '').trim();
        const studentName = String(req.body.studentName || 'Student').trim();
        const forceSend = req.body.force === true;

        const cleanPhone = normalizeWhatsAppPhone(rawPhone);
        if (!cleanPhone || cleanPhone.length < 10 || !messageText) {
            return res.status(400).json({ ok: false, error: 'Missing valid phone number or message text' });
        }

        // Anti-loop cooldown check (protects against stuck 8-second frontend retry loops)
        if (!forceSend) {
            const recent = recentSentCache.get(cleanPhone);
            if (recent) {
                const age = Date.now() - recent.ts;
                if (recent.status === 'ok' && age < SUCCESS_COOLDOWN_MS) {
                    return res.status(200).json({
                        ok: true,
                        skipped: true,
                        note: 'Already sent to this number recently (anti-duplicate guard)',
                        to: cleanPhone
                    });
                }
                if (recent.status === 'error' && age < FAILURE_COOLDOWN_MS) {
                    return res.status(429).json({
                        ok: false,
                        error: `Cooldown active (${Math.ceil((FAILURE_COOLDOWN_MS - age) / 1000)}s) after previous error: ${recent.error}`
                    });
                }
            }
        }

        const result = await sendWhatsAppDM(cleanPhone, messageText, studentName);
        recentSentCache.set(cleanPhone, { ts: Date.now(), status: 'ok', error: null });
        console.log(`✅ [Prayer Portal Bot] Sent reminder to +${result.cleanPhone} (${studentName})`);

        return res.status(200).json({
            ok: true,
            idMessage: result.sentMsg?.key?.id || ('WA_BOT_' + Date.now()),
            to: result.cleanPhone,
            jid: result.jid
        });
    } catch (err) {
        const cleanPhone = normalizeWhatsAppPhone(req.body.phone || req.body.to || req.body.chatId || '');
        if (cleanPhone) {
            recentSentCache.set(cleanPhone, { ts: Date.now(), status: 'error', error: err.message });
        }
        return res.status(500).json({
            ok: false,
            error: err.message,
            baileysVersion: INSTALLED_BAILEYS_VERSION,
            waWebVersion: activeWaWebVersion.join('.')
        });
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
        baileysVersion: INSTALLED_BAILEYS_VERSION,
        waWebVersion: activeWaWebVersion.join('.'),
        hasSessionBackup: Boolean(getSessionBackupString()),
        usingEnvBackup: Boolean(ENV_SESSION_DATA)
    });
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
    await startSchedulerBot(true);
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
    await startSchedulerBot(true);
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
        await startSchedulerBot(true);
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
    await startSchedulerBot(true);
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
        <title>WA Auto-Scheduler Hub (v4.1)</title>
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
                <h2 style="margin:0;">⏰ WA Auto-Scheduler Bot v4.1</h2>
                <span class="badge" id="conn-badge">Checking...</span>
            </div>
            <p style="color:#8696a0; font-size:14px; margin-top:8px;">
                <strong>Status:</strong> <span id="status-text" style="color:#00a884; font-weight:bold;">${botConnectionStatus}</span><br>
                <strong>Owner DM:</strong> +${RAW_OWNER} &bull; <strong>Bot Line:</strong> +<span id="bot-num">${pairingPhoneNumber}</span><br>
                <strong>Connected Group:</strong> <span id="bound-group-text">${targetGroupName || targetGroupJid || 'Not bound yet'}</span> &bull; <strong>Schedules:</strong> <span id="sched-count">${scheduledMessages.length}</span><br>
                <strong>Engine:</strong> Baileys v<span id="baileys-ver">${INSTALLED_BAILEYS_VERSION}</span> &bull; WA Web <span id="wa-ver">${activeWaWebVersion.join('.') || '...'}</span>
            </p>
            <hr style="border-color:#2a3942; margin: 18px 0;">

            <div id="connected-view" style="display:none; text-align:center; padding:10px 0;">
                <h3 style="color:#00a884; font-size:22px; margin-bottom:8px;">✅ WhatsApp Scheduler Bot is Online 24/7!</h3>
                <p style="font-size:14px; color:#d1d7db;">Connected group receives <strong>only scheduled messages</strong>.<br>Control everything privately in DM with <code>.groups</code>, <code>.bind 1</code>, and <code>.schedule daily 07:00 Assalamu Alaikum!</code></p>
                <div style="margin-top:16px; display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
                    <a class="btn" href="/backup">🔐 Get SESSION_DATA Key</a>
                    <a class="btn btn-secondary" href="/heal">🩺 Heal Signal Sessions</a>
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
                    document.getElementById('bound-group-text').textContent = data.boundGroup || 'Not bound yet';
                    document.getElementById('sched-count').textContent = data.scheduledCount || 0;
                    if (data.waWebVersion) document.getElementById('wa-ver').textContent = data.waWebVersion;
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
app.get('/ping', (req, res) => res.status(200).send('PONG - Scheduler Bot Awake 24/7'));

// Reset broken Signal message sessions (fixes Bad MAC) WITHOUT logging out WhatsApp
app.get('/heal', async (req, res) => {
    try {
        jidCache.clear();
        recentSentCache.clear();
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
        res.status(200).send('✅ Signal sessions & JID cache refreshed! Send .menu in DM on WhatsApp now.');
    } catch (e) {
        res.status(500).send('Heal error: ' + e.message);
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 24/7 Keep-Alive & Scheduler Server running on port ${PORT}`);
    console.log(`📦 Installed @whiskeysockets/baileys: v${INSTALLED_BAILEYS_VERSION}`);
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
// 1B. 24/7 SERVER-SIDE 9:00 PM IST FIRESTORE PRAYER REMINDER ENGINE (DM ONLY)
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

    // Deduplicate across duplicate Firestore classes by studentId and phone+studentName
    const processedStudentKeys = new Set();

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
                const stName = (stFields.name?.stringValue || '').trim();
                if (!stName) continue;

                const numMatch = className.match(/\d+/);
                const prefix = numMatch ? numMatch[0] : 'S';
                const stId = (stFields.studentId?.stringValue || `HIM-${prefix}${String(idx + 1).padStart(2, '0')}`).toUpperCase();
                const phone1 = (stFields.phone1?.stringValue || '').trim();
                const phone2 = (stFields.phone2?.stringValue || '').trim();

                const validPhones = [...new Set(
                    [phone1, phone2]
                        .map(p => normalizeWhatsAppPhone(p))
                        .filter(p => p.length >= 10 && p.length <= 15)
                )];

                // Skip empty duplicate student records that have no phones if we already processed them,
                // or track once we actually have a student with phones
                const dedupeKey = `${stId}::${stName.toLowerCase()}`;
                if (validPhones.length === 0) continue;
                if (processedStudentKeys.has(dedupeKey)) continue;
                processedStudentKeys.add(dedupeKey);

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

                    const sheetUrl = `${PRAYER_PORTAL_DOMAIN}/?class=${encodeURIComponent(className)}&id=${encodeURIComponent(stId)}&name=${encodeURIComponent(stName)}&sheet=only`;
                    const statusLine = (!openedToday && doneCount === 0)
                        ? `No prayer entry has been marked on your sheet today (*0/5 prayers ticked*).`
                        : `You have only marked *${doneCount}/5 prayers* today (Pending: *${missing.join(', ')}*).`;

                    const msgText = `*HIM PULLANITHAZHAM (${className}) - 9:00 PM Prayer Reminder* 🌙\nAssalamu Alaikum *${stName}* (ID: *${stId}*),\n\n${statusLine}\n\nPlease tap your personal Prayer Sheet link below and mark your daily prayers before sleeping:\n${sheetUrl}`;

                    let deliveredAny = false;
                    for (const cleanP of validPhones) {
                        try {
                            await sendWhatsAppDM(cleanP, msgText, stName);
                            deliveredAny = true;
                        } catch (sendErr) {
                            console.error(`Failed sending 9PM reminder to ${stName} (+${cleanP}):`, sendErr.message);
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
// 2. WHATSAPP BOT CORE LOGIC (SILENT IN GROUPS — DM CONTROLS ONLY)
// ============================================================================
const logger = pino({ level: 'silent' });

const retryMap = new Map();
const msgRetryCounterCache = {
    get: (key) => retryMap.get(key),
    set: (key, val) => retryMap.set(key, val),
    del: (key) => retryMap.delete(key),
    flushAll: () => retryMap.clear()
};

async function refreshParticipatingGroups(sock) {
    const groupsObj = await sock.groupFetchAllParticipating();
    cachedGroupsList = Object.values(groupsObj || {})
        .map(g => ({ id: g.id, subject: g.subject || 'Unnamed Group' }))
        .sort((a, b) => a.subject.localeCompare(b.subject));
    return cachedGroupsList;
}

async function getLiveWhatsAppVersion() {
    if (typeof fetchLatestWaWebVersion === 'function') {
        try {
            const r = await fetchLatestWaWebVersion();
            if (r && r.isLatest && Array.isArray(r.version)) {
                console.log('🌐 Using live WA Web version (fetchLatestWaWebVersion):', r.version.join('.'));
                return r.version;
            }
        } catch (e) {}
    }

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

    if (typeof fetchLatestBaileysVersion === 'function') {
        try {
            const r = await fetchLatestBaileysVersion();
            if (r && r.isLatest && Array.isArray(r.version)) {
                console.log('🌐 Using Baileys repo version:', r.version.join('.'));
                return r.version;
            }
        } catch (e) {}
    }

    const fallback = [2, 3000, 1056109635];
    console.log('🌐 Using fallback WA Web version:', fallback.join('.'));
    return fallback;
}

async function startSchedulerBot(forceRestart = false) {
    if (isConnecting && !forceRestart) return;
    isConnecting = true;

    const mySocketId = ++currentSocketId;
    let pairingRequestedForThisSocket = false;

    try {
        // Ensure Baileys v7 ESM module is loaded before initializing socket
        await loadBaileys();

        if (wsKeepAliveInterval) { clearInterval(wsKeepAliveInterval); wsKeepAliveInterval = null; }
        if (activeSock) {
            try { activeSock.ev.removeAllListeners(); activeSock.ws.close(); } catch (e) {}
            activeSock = null;
        }

        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        restoreSessionFromEnv();

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const version = await getLiveWhatsAppVersion();
        activeWaWebVersion = version;

        const sock = makeWASocket({
            version,
            logger,
            auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
            msgRetryCounterCache,
            browser: typeof Browsers.macOS === 'function' ? Browsers.macOS('Chrome') : ['Mac OS', 'Chrome', '14.4.1'],
            markOnlineOnConnect: true,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            shouldIgnoreJid: (jid) => !jid || jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid === 'status@broadcast' || jid.endsWith('@broadcast'),
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 20000,
            retryRequestDelayMs: 1000,
            maxMsgRetryCount: 2,
            getMessage: async (key) => {
                if (key && key.id && sentMessagesStore.has(key.id)) {
                    return sentMessagesStore.get(key.id);
                }
                return undefined;
            }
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
                    setTimeout(() => startSchedulerBot(false), 3000);
                } else if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
                    botConnectionStatus = 'Handshake complete! Finalizing login...';
                    setTimeout(() => startSchedulerBot(false), 1000);
                } else if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
                    botConnectionStatus = 'Syncing with new deploy instance...';
                    setTimeout(() => startSchedulerBot(false), 8000);
                } else {
                    const retryDelay = statusCode === 405 ? 6000 : 2500;
                    botConnectionStatus = `Auto-reconnecting session (Code ${statusCode || 'network'})...`;
                    setTimeout(() => startSchedulerBot(false), retryDelay);
                }
            }

            if (connection === 'open') {
                if (mySocketId !== currentSocketId) return;
                isConnected = true;
                isConnecting = false;
                latestPairingCode = 'CONNECTED ✅';
                latestQrDataUrl = null;
                botConnectionStatus = 'Connected & Scheduling 24/7 ✅';
                console.log(`✅ WhatsApp Scheduler Bot (+${pairingPhoneNumber}) is Connected!`);

                try {
                    if (typeof sock.uploadPreKeysToServerIfRequired === 'function') await sock.uploadPreKeysToServerIfRequired();
                    else if (typeof sock.uploadPreKeys === 'function') await sock.uploadPreKeys();
                    if (typeof sock.assertSessions === 'function') {
                        await sock.assertSessions([OWNER_NUMBER], true);
                    }
                } catch (e) {}

                if (wsKeepAliveInterval) clearInterval(wsKeepAliveInterval);
                wsKeepAliveInterval = setInterval(async () => {
                    if (activeSock && isConnected) {
                        try { await activeSock.sendPresenceUpdate('available'); } catch (e) {}
                    }
                }, 45000);
            }
        });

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

        // Listen for Owner DM commands ONLY (Strictly silent in all groups)
        sock.ev.on('messages.upsert', async ({ messages }) => {
            for (const msg of messages) {
                if (!msg || !msg.message) continue;

                const remoteJid = msg.key.remoteJid;
                if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@broadcast')) continue;
                if (remoteJid.endsWith('@g.us')) continue;

                const text = extractMessageText(msg.message).trim();
                if (!text) continue;

                if (msg.key.fromMe && /^(✅|📭|⚠️|🔓|🗑️|❌|📋|⏰|📅|🌙|🤖)/.test(text)) {
                    continue;
                }

                if (!text.startsWith('!') && !text.startsWith('.')) continue;

                const withoutPrefix = text.slice(1).trim();
                if (!withoutPrefix) continue;

                const args = withoutPrefix.split(/\s+/);
                const cmd = '!' + args.shift().toLowerCase();
                const query = args.join(' ').trim();

                const isLid = remoteJid.endsWith('@lid');
                const senderAlt = msg.key.remoteJidAlt || '';
                const isOwner =
                    msg.key.fromMe ||
                    remoteJid.includes(RAW_OWNER) ||
                    senderAlt.includes(RAW_OWNER) ||
                    isLid;

                if (!isOwner) continue;

                try {
                    if (cmd === '!alive' || cmd === '!ping' || cmd === '!help' || cmd === '!menu' || cmd === '!msnu' || cmd === '!start') {
                        const boundDisplay = targetGroupJid
                            ? `${targetGroupName ? targetGroupName + ' ' : ''}(${targetGroupJid})`
                            : 'Not bound yet (Send .groups in DM)';
                        await sock.sendMessage(remoteJid, {
                            text: `⏰ *WA Auto-Scheduler Bot v4.1 ONLINE!* ✅\n\n` +
                                  `📌 *Connected Group:* ${boundDisplay}\n` +
                                  `📅 *Auto-Scheduled Messages:* ${scheduledMessages.length}\n` +
                                  `📦 *Engine:* Baileys v${INSTALLED_BAILEYS_VERSION}\n` +
                                  `🔇 *Group Mode:* Scheduled Messages ONLY\n\n` +
                                  `*📌 Bind Group from DM:*\n` +
                                  `• \`.groups\` (List all bot groups with numbers)\n` +
                                  `• \`.bind <number>\` (Bind group from DM, e.g. \`.bind 1\`)\n` +
                                  `• \`.unbind\` (Unbind current group)\n\n` +
                                  `*⏰ Automatic Scheduled Messages (IST):*\n` +
                                  `• \`.schedule <days> <time> <message>\`\n` +
                                  `• \`.schedules\` (View all scheduled messages)\n` +
                                  `• \`.delschedule <number>\` (Delete a schedule)\n` +
                                  `• \`.testschedule <number>\` (Test send a schedule now)\n\n` +
                                  `*🌙 Prayer Reminder:*\n` +
                                  `• \`.remind\` (Run 9:00 PM student DM reminder check)`
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!groups' || cmd === '!listgroups') {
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

                    if (cmd === '!bind') {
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

                        if (query.endsWith('@g.us')) {
                            let grpName = '';
                            try {
                                const meta = await sock.groupMetadata(query);
                                grpName = meta?.subject || '';
                            } catch (e) {}
                            saveBoundGroupJid(query, grpName);
                            await sock.sendMessage(remoteJid, {
                                text: `✅ *Bound Group via DM!*\n📌 *Group:* ${grpName || query}\n🆔 \`${query}\``
                            }, { quoted: msg });
                            continue;
                        }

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
                            text: `✅ *Bound Group Successfully from DM!*\n\n📌 *Group Name:* ${selectedGroup.subject}\n🆔 *Group ID:* \`${selectedGroup.id}\``
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!unbind') {
                        saveBoundGroupJid(null, '');
                        await sock.sendMessage(remoteJid, { text: `🔓 Unbound group!` }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!schedule' || cmd === '!setmsg' || cmd === '!addmsg') {
                        if (!targetGroupJid) {
                            await sock.sendMessage(remoteJid, {
                                text: `⚠️ *No Group Bound Yet!*\nFirst run \`.groups\` and \`.bind <number>\` in DM.`
                            }, { quoted: msg });
                            continue;
                        }

                        if (args.length < 3) {
                            await sock.sendMessage(remoteJid, {
                                text: `⚠️ *Usage:* \`.schedule <days> <time> <message>\``
                            }, { quoted: msg });
                            continue;
                        }

                        const rawDays = args[0];
                        const rawTime = args[1];
                        const messageBody = args.slice(2).join(' ').trim();

                        const parsedDays = parseScheduleDays(rawDays);
                        if (!parsedDays) {
                            await sock.sendMessage(remoteJid, {
                                text: `❌ Invalid days: \`${rawDays}\``
                            }, { quoted: msg });
                            continue;
                        }

                        const parsedTime = parseScheduleTime(rawTime);
                        if (!parsedTime) {
                            await sock.sendMessage(remoteJid, {
                                text: `❌ Invalid time: \`${rawTime}\``
                            }, { quoted: msg });
                            continue;
                        }

                        const destJid = targetGroupJid;
                        const destName = targetGroupName || targetGroupJid;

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
                                  `💬 *Message:* ${newSchedule.message}`
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!schedules' || cmd === '!listmsg' || cmd === '!msgs') {
                        if (scheduledMessages.length === 0) {
                            await sock.sendMessage(remoteJid, {
                                text: `📭 *No scheduled messages set yet.*`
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
                            text: `📅 *Automatic Scheduled Messages (${scheduledMessages.length}):*\n\n${listText}`
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!delschedule' || cmd === '!delmsg' || cmd === '!removemsg') {
                        const idx = parseInt(query, 10) - 1;
                        if (isNaN(idx) || idx < 0 || idx >= scheduledMessages.length) {
                            await sock.sendMessage(remoteJid, { text: '⚠️ Invalid schedule number. Send `.schedules` first.' }, { quoted: msg });
                            continue;
                        }
                        const removed = scheduledMessages.splice(idx, 1)[0];
                        await persistBotConfigToCloud();
                        await sock.sendMessage(remoteJid, {
                            text: `🗑️ *Deleted Schedule:*\n📅 ${removed.dayLabel} at ${removed.timeDisplay} — "${removed.message}"`
                        }, { quoted: msg });
                        continue;
                    }

                    if (cmd === '!testschedule' || cmd === '!testmsg') {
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
                        const sentMsg = await sock.sendMessage(dest, { text: sched.message });
                        rememberSentMessage(sentMsg, sched.message);
                        await sock.sendMessage(remoteJid, {
                            text: `✅ *Test Sent!* Delivered schedule #${idx + 1} to *${sched.targetName || dest}*.`
                        }, { quoted: msg });
                        continue;
                    }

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

                    await sock.sendMessage(remoteJid, { text: `🤖 Unknown command \`${text}\`. Type \`.menu\` to see scheduler commands.` }, { quoted: msg });
                } catch (err) {
                    console.error('Bot Command Error:', err);
                    await sock.sendMessage(remoteJid, { text: '⚠️ Error: ' + err.message });
                }
            }
        });
    } catch (initErr) {
        isConnecting = false;
        setTimeout(() => startSchedulerBot(false), 5000);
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
process.on('unhandledRejection', (reason) => {
    const msg = reason?.message || String(reason || '');
    if (msg.includes('bad-request') && reason?.data === 400) return;
    console.error('Unhandled rejection:', msg);
});

startSchedulerBot(false);
