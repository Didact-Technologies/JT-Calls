#!/usr/bin/env node
'use strict';

/**
 * JT-Calls — an in-browser softphone for Twilio Voice.
 *
 *  • Talk through your computer/phone browser — mic + speakers.
 *  • Outbound: type a number, it dials out as your Twilio number.
 *  • Inbound: calls to your Twilio number ring inside the app.
 *  • Call history (incl. missed/declined) logged to calls.json and
 *    streamed live to the UI over SSE.
 *  • Optional: missed calls (and who picked up answered ones) post to Missive.
 *
 * Endpoints:
 *   Local-only (blocked via ngrok/public — loopback + Host check):
 *     GET  /             → the app UI
 *     GET  /token        → Access Token so the browser can register
 *     GET  /api/history  → call history (newest first)
 *     GET  /api/events   → SSE stream; "update" fires when history changes
 *     GET  /api/config   → number + identity for the UI
 *     POST /api/declined → the app declined the current ringing call
 *   Public (Twilio webhooks; optionally gated by WEBHOOK_SECRET):
 *     POST /voice        → TwiML for outbound (client→PSTN) and inbound (PSTN→client)
 *     POST /voice/after  → <Dial> outcome: answered/missed/canceled + duration
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const twilio = require('twilio');

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_API_KEY,
  TWILIO_API_SECRET,
  TWIML_APP_SID,
  TWILIO_NUMBER,
  CLIENT_IDENTITY = 'jayce',
  PORT = 3000,
  VALIDATE_TWILIO = 'false',
  TWILIO_AUTH_TOKEN,        // only needed if VALIDATE_TWILIO=true
  MISSED_CALL_MESSAGE = 'Thanks for calling Jayce Tutoring. We cannot take your call right now. Please send us a text and we will get back to you shortly.',
  MISSIVE_API_TOKEN,        // optional: post missed calls into Missive
  INBOUND_RING_SECONDS = '25',
  // Comma-separated dial prefixes the app may call, e.g. "+61,+64".
  // Prevents a stolen token from dialing premium-rate/international numbers.
  ALLOWED_DIAL_PREFIXES = '+61',
  // Optional: shared secret for the Twilio webhooks. When set, the console
  // URLs must include it:  https://<public-url>/voice?key=<secret>
  WEBHOOK_SECRET,
  // Password for accessing the app from the internet (hosted mode).
  // Local requests from the same machine never need it.
  APP_PASSWORD,
  // Signs session cookies. Auto-generated per boot if unset (sessions then
  // reset on restart — set it in hosted mode so logins survive deploys).
  SESSION_SECRET = crypto.randomBytes(32).toString('hex'),
  // Where calls.json / settings.json live (point at a mounted volume when hosted).
  DATA_DIR = __dirname,
  // Number of proxy hops in front of the app (1 for most PaaS: Railway/Render/Fly).
  // Must NOT be "true"/unbounded, or a client can spoof req.ip via X-Forwarded-For
  // and defeat the login rate limit.
  TRUST_PROXY = '1',
} = process.env;

// --- Config check ---
const required = ['TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY', 'TWILIO_API_SECRET', 'TWIML_APP_SID', 'TWILIO_NUMBER'];
const missing = required.filter((k) => {
  const v = String(process.env[k] || '');
  return !v || v.includes('xxxx') || v.includes('TODO');
});
if (missing.length) {
  console.error(`\n  Missing config in .env: ${missing.join(', ')}`);
  console.error('  See the README "Setup" section.\n');
  process.exit(1);
}

// Hosted mode = a password is set. In that mode the Twilio webhooks are
// internet-exposed, so they MUST be gated (secret key or signature validation),
// otherwise anyone could forge history rows / spam Missive. Fail fast.
if (APP_PASSWORD && !WEBHOOK_SECRET && VALIDATE_TWILIO !== 'true') {
  console.error('\n  Refusing to start: APP_PASSWORD is set (hosted mode) but the Twilio');
  console.error('  webhooks are unprotected. Set WEBHOOK_SECRET (recommended) or');
  console.error('  VALIDATE_TWILIO=true in your environment.\n');
  process.exit(1);
}

const { VoiceResponse } = twilio.twiml;
const RING_SECONDS = parseInt(INBOUND_RING_SECONDS, 10) || 25;
const DIAL_PREFIXES = ALLOWED_DIAL_PREFIXES.split(',').map((p) => p.trim()).filter(Boolean);

const app = express();
// Trust a FIXED number of proxy hops so req.ip is the real client and can't be
// spoofed via X-Forwarded-For (which would defeat the login rate limit).
app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? parseInt(TRUST_PROXY, 10) : 1);
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

function toE164(raw) {
  let n = String(raw || '').trim().replace(/[\s()-]/g, '');
  if (!n) return '';
  if (n.startsWith('+')) return n;
  if (n.startsWith('0')) return '+61' + n.slice(1); // AU local -> +61
  if (n.startsWith('61')) return '+' + n;
  return '+' + n;
}

// Only real Twilio call SIDs may create history rows (blocks forged entries).
const isCallSid = (s) => /^CA[0-9a-f]{32}$/.test(s);
// Only phone-number-shaped peers reach history/Missive (blocks markdown injection).
const sanePeer = (s) => (/^\+[0-9]{6,15}$/.test(s) ? s : 'unknown');
const dialAllowed = (num) => DIAL_PREFIXES.some((p) => num.startsWith(p));

// ---------------------------------------------------------------------------
// Call history — persisted atomically to calls.json, streamed over SSE.
// ---------------------------------------------------------------------------
const HISTORY_FILE = path.join(DATA_DIR, 'calls.json');
const HISTORY_CAP = 500;

let history = [];
try {
  history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  if (!Array.isArray(history)) throw new Error('not an array');
} catch (err) {
  if (err.code !== 'ENOENT') {
    // Corrupt file: keep the evidence, start fresh, and say so loudly.
    const bad = HISTORY_FILE + '.corrupt';
    try { fs.renameSync(HISTORY_FILE, bad); } catch {}
    console.error(`  WARNING: calls.json was unreadable (${err.message}); moved to ${path.basename(bad)}`);
  }
  history = [];
}

// Serialized atomic writes: one in flight, latest state coalesced into the next.
let writing = false, dirty = false;
function saveHistory() {
  if (history.length > HISTORY_CAP) history = history.slice(-HISTORY_CAP);
  if (writing) { dirty = true; return; }
  writing = true;
  const tmp = HISTORY_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(history, null, 2), (werr) => {
    if (werr) { console.error('  history write failed:', werr.message); writing = false; return; }
    fs.rename(tmp, HISTORY_FILE, (rerr) => {
      if (rerr) console.error('  history rename failed:', rerr.message);
      writing = false;
      if (dirty) { dirty = false; saveHistory(); }
    });
  });
}

// New-entry rate limit: a webhook flood can't evict genuine history.
let insertTimes = [];
function mayInsert() {
  const now = Date.now();
  insertTimes = insertTimes.filter((t) => now - t < 60000);
  if (insertTimes.length >= 20) return false;
  insertTimes.push(now);
  return true;
}

function upsertCall(sid, patch, { allowCreate = true } = {}) {
  let entry = history.find((c) => c.sid === sid);
  if (!entry) {
    if (!allowCreate || !isCallSid(sid) || !mayInsert()) return null;
    entry = { sid };
    history.push(entry);
  }
  Object.assign(entry, patch);
  saveHistory();
  broadcast();
  return entry;
}

// ---------------------------------------------------------------------------
// Settings — persisted to settings.json. forwardNumbers ring simultaneously
// with the app on inbound calls; first to answer wins.
// ---------------------------------------------------------------------------
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
let settings = { forwardNumbers: [], blockedNumbers: [], blockAnonymous: false };
try {
  const loaded = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  if (loaded && Array.isArray(loaded.forwardNumbers)) settings = { ...settings, ...loaded };
} catch { /* first run */ }
if (!Array.isArray(settings.blockedNumbers)) settings.blockedNumbers = [];
settings.blockAnonymous = Boolean(settings.blockAnonymous);

// Blocked callers: rejected (busy) before anything rings. Any country allowed.
const BLOCK_CAP = 200;
const blockedSet = () => new Set(settings.blockedNumbers.map((b) => b.number));
// Withheld / private caller IDs as Twilio reports them.
const isAnonymous = (from) =>
  !from || /^(anonymous|restricted|private|unknown|unavailable)$/i.test(from) ||
  ['+266696687', '+7378742833', '+2562533', '+8656696'].includes(from);

function saveSettings() {
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(settings, null, 2), (werr) => {
    if (werr) return console.error('  settings write failed:', werr.message);
    fs.rename(tmp, SETTINGS_FILE, (rerr) => {
      if (rerr) console.error('  settings rename failed:', rerr.message);
    });
  });
}

// Validate a submitted forward-number list down to something safe to dial.
function cleanForwardNumbers(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const item of list.slice(0, 5)) {           // at most 5 targets
    const number = toE164(item && item.number);
    if (!/^\+[0-9]{6,15}$/.test(number)) return null;
    if (!dialAllowed(number)) return null;         // same allowlist as outbound
    if (number === TWILIO_NUMBER) return null;     // would loop the call
    if (seen.has(number)) continue;
    seen.add(number);
    out.push({
      number,
      enabled: Boolean(item.enabled),
      screen: item.screen !== false,               // screening defaults ON
    });
  }
  return out;
}

// --- SSE: push "update" to the UI whenever history changes ---
const sseClients = new Set();
function broadcast() {
  for (const res of sseClients) res.write('data: update\n\n');
}
setInterval(() => {
  for (const res of sseClients) res.write(': ping\n\n');
}, 25000).unref();

// --- Sweep: entries stuck in "ringing" (missed webhook, caller abandoned
//     during an ngrok hiccup, server restart...) get resolved, not stranded.
setInterval(() => {
  const cutoff = Date.now() - (RING_SECONDS + 60) * 1000;
  for (const c of history) {
    if (c.status === 'answered') {
      // Picked up, but /voice/after never arrived (restart, ngrok drop…).
      if (Date.now() - new Date(c.startedAt).getTime() > 6 * 3600 * 1000) {
        c.status = 'completed';
        saveHistory();
        broadcast();
      }
      continue;
    }
    if (c.status !== 'ringing') continue;
    if (new Date(c.startedAt).getTime() > cutoff) continue;
    if (c.direction === 'inbound') {
      c.status = 'missed';
      notifyMissive(c);
    } else {
      c.status = 'canceled';
    }
    saveHistory();
    broadcast();
  }
}, 30000).unref();

// ---------------------------------------------------------------------------
// Missive (optional): post missed calls into your team inbox.
// https://missiveapp.com/help/api-documentation/rest-endpoints
// ---------------------------------------------------------------------------
// Discovered once at boot: without explicit inbox routing, Missive accepts a
// post but files the conversation OUTSIDE every inbox — no badge, no push.
let missiveRoute = null;
async function discoverMissiveRoute() {
  if (!MISSIVE_API_TOKEN) return;
  const get = async (p) => {
    const r = await fetch(`https://public.missiveapp.com/v1${p}`, {
      headers: { Authorization: `Bearer ${MISSIVE_API_TOKEN}` },
    });
    if (!r.ok) throw new Error(`${p} → HTTP ${r.status}`);
    return r.json();
  };
  try {
    const { organizations } = await get('/organizations');
    const org = organizations && organizations[0];
    if (!org) throw new Error('no organization on this token');
    const { teams } = await get('/teams');
    const team = (teams || []).find((t) => t.organization === org.id && t.team_inbox_enabled);
    if (team) {
      missiveRoute = { organization: org.id, team: team.id, add_to_team_inbox: true };
      console.log(`  Missive routing: team inbox "${team.name}"`);
    } else {
      // No team inbox — fall back to every org user's personal inbox.
      const { users } = await get('/users');
      missiveRoute = {
        organization: org.id,
        add_users: (users || []).map((u) => u.id),
        add_to_inbox: true,
      };
      console.log(`  Missive routing: personal inboxes (${(users || []).length} users)`);
    }
  } catch (err) {
    console.error('  Missive route discovery failed:', err.message, '— posts may not reach an inbox');
  }
}

const sydneyTime = (iso) => new Date(iso).toLocaleString('en-AU', {
  timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short',
});

function notifyMissive(entry) {
  return postToMissive(entry, {
    markdown: `📞 **Missed call** from **${entry.peer}** at ${sydneyTime(entry.startedAt)} (rang ${TWILIO_NUMBER}).`,
    title: 'Missed call',
    body: `${entry.peer} tried to call ${TWILIO_NUMBER}`,
  });
}

function notifyMissivePickup(entry) {
  return postToMissive(entry, {
    markdown: `✅ Call from **${entry.peer}** at ${sydneyTime(entry.startedAt)} **picked up by ${entry.answeredBy}**.`,
    title: 'Call picked up',
    body: `${entry.peer} → picked up by ${entry.answeredBy}`,
  });
}

async function postToMissive(entry, { markdown, title, body }) {
  if (!MISSIVE_API_TOKEN) return;
  try {
    if (!missiveRoute) await discoverMissiveRoute();
    const resp = await fetch('https://public.missiveapp.com/v1/posts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${MISSIVE_API_TOKEN}`,
      },
      body: JSON.stringify({
        posts: {
          ...(missiveRoute || {}),
          references: [`jt-calls/${entry.peer}`],   // one Missive conversation per caller
          conversation_subject: `Calls · ${entry.peer}`,
          username: 'JT Calls',
          username_icon: 'https://em-content.zobj.net/source/apple/391/telephone-receiver_1f4de.png',
          markdown,
          notification: { title, body },
        },
      }),
    });
    if (!resp.ok) console.error('  Missive post failed:', resp.status, await resp.text().catch(() => ''));
  } catch (err) {
    console.error('  Missive post failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Access token: lets the browser register as a Twilio Voice client.
//
// Minted by hand (not via AccessToken) so we can backdate `iat` by 5 minutes.
// This machine's clock can drift ahead of real time; a token "issued in the
// future" is rejected by Twilio signaling with 31204 "JWT is invalid".
// ---------------------------------------------------------------------------
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

function mintVoiceToken() {
  const now = Math.floor(Date.now() / 1000);
  const iat = now - 300;       // 5 min in the past: immune to clock drift
  const exp = now + 3600;      // still valid for ~1 hour of real time
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: `${TWILIO_API_KEY}-${iat}`,
    grants: {
      identity: CLIENT_IDENTITY,
      voice: {
        incoming: { allow: true },                       // inbound rings the app
        outgoing: { application_sid: TWIML_APP_SID },    // outbound runs /voice
      },
    },
    iat,
    exp,
    iss: TWILIO_API_KEY,
    sub: TWILIO_ACCOUNT_SID,
  };
  const unsigned = `${b64url(header)}.${b64url(payload)}`;
  const sig = crypto.createHmac('sha256', TWILIO_API_SECRET).update(unsigned).digest('base64url');
  return `${unsigned}.${sig}`;
}

// ---------------------------------------------------------------------------
// PUBLIC routes first: Twilio webhooks. Registered before the local-only
// guard so calls keep working through ngrok.
// ---------------------------------------------------------------------------

// Optional shared-secret gate for the webhooks.
function webhookKeyGuard(req, res, next) {
  if (!WEBHOOK_SECRET) return next();
  if (req.query.key === WEBHOOK_SECRET) return next();
  res.status(403).send('Forbidden');
}

function webhookUrl(pathname) {
  if (!WEBHOOK_SECRET) return pathname;
  const joiner = pathname.includes('?') ? '&' : '?';
  return `${pathname}${joiner}key=${encodeURIComponent(WEBHOOK_SECRET)}`;
}

// Voice webhook: used for BOTH directions.
const voiceHandler = (req, res) => {
  const twiml = new VoiceResponse();
  const from = String(req.body.From || '');
  const to = String(req.body.To || '');
  const callSid = String(req.body.CallSid || '');

  if (from.startsWith('client:')) {
    // Outbound: browser → phone number
    const peer = toE164(to);
    if (!dialAllowed(peer)) {
      upsertCall(callSid, {
        direction: 'outbound', peer: sanePeer(peer),
        startedAt: new Date().toISOString(), status: 'blocked',
      });
      twiml.say({ voice: 'alice', language: 'en-AU' },
        'That destination is not on the allowed list. Update ALLOWED_DIAL_PREFIXES to enable it.');
      return res.type('text/xml').send(twiml.toString());
    }
    upsertCall(callSid, {
      direction: 'outbound', peer,
      startedAt: new Date().toISOString(), status: 'ringing',
    });
    const dial = twiml.dial({
      callerId: TWILIO_NUMBER, answerOnBridge: true,
      action: webhookUrl('/voice/after'), method: 'POST',
    });
    dial.number(peer);
  } else if (blockedSet().has(toE164(from)) || (settings.blockAnonymous && isAnonymous(from))) {
    // Blocked caller: reject with busy — nothing rings, no Missive post,
    // and Twilio doesn't bill rejected calls.
    upsertCall(callSid, {
      direction: 'inbound', peer: sanePeer(toE164(from)),
      startedAt: new Date().toISOString(), status: 'rejected',
    });
    twiml.reject({ reason: 'busy' });
  } else {
    // Inbound: phone → browser client.
    // No callerId here: the app should see the real caller's number.
    upsertCall(callSid, {
      direction: 'inbound', peer: sanePeer(from),
      startedAt: new Date().toISOString(), status: 'ringing',
    });
    const dial = twiml.dial({
      answerOnBridge: true,
      timeout: RING_SECONDS,
      action: webhookUrl('/voice/after'), method: 'POST',
    });
    // Simultaneous ring: the app plus every enabled forward number.
    // First to answer wins; the rest stop ringing.
    // Each leg reports its pickup so the call leaves "ringing" right away
    // (otherwise the stale-ringing sweep flags long answered calls as missed).
    const parent = encodeURIComponent(callSid);
    const onAnswer = {
      statusCallbackEvent: 'answered',
      statusCallback: webhookUrl(`/voice/answered?parent=${parent}`),
      statusCallbackMethod: 'POST',
    };
    dial.client(onAnswer, CLIENT_IDENTITY);
    for (const f of settings.forwardNumbers) {
      if (!f.enabled) continue;
      // Screening makes a human press a key to accept, so a switched-off
      // phone's voicemail can't answer first and swallow the call. Its
      // "answered" event would fire for voicemail too, so screened legs
      // report pickup from /voice/screen/ok instead.
      const attrs = f.screen
        ? { url: webhookUrl(`/voice/screen?parent=${parent}`), method: 'POST' }
        : onAnswer;
      dial.number(attrs, f.number);
    }
  }

  res.type('text/xml').send(twiml.toString());
};

// <Dial> outcome. Twilio quirk this handler must respect: when the CALLER
// hangs up while the far end is still ringing, DialCallStatus is 'completed'
// — NOT 'no-answer'/'canceled'. The reliable "was it answered?" signal is
// the presence of DialCallDuration (sent only if the dialed leg answered).
const afterHandler = (req, res) => {
  const callSid = String(req.body.CallSid || '');
  const dialStatus = String(req.body.DialCallStatus || '');
  const callStatus = String(req.body.CallStatus || '');
  const duration = parseInt(req.body.DialCallDuration, 10);
  const answered = dialStatus === 'completed' && !Number.isNaN(duration);

  const entry = history.find((c) => c.sid === callSid);
  const twiml = new VoiceResponse();

  if (entry) {
    if (entry.status === 'declined') {
      // The app actively declined it — keep that status, no Missive alert.
    } else if (answered || entry.answeredBy) {
      upsertCall(callSid, {
        status: 'completed', ...(Number.isNaN(duration) ? {} : { duration }),
      }, { allowCreate: false });
    } else if (entry.direction === 'inbound') {
      // Rang out or the caller gave up → missed.
      upsertCall(callSid, { status: 'missed', dialStatus }, { allowCreate: false });
      notifyMissive(entry);
      // Only speak if the caller is still on the line.
      if (callStatus === 'in-progress') {
        twiml.say({ voice: 'alice', language: 'en-AU' }, MISSED_CALL_MESSAGE);
      }
    } else {
      // Outbound that never connected: user canceled, busy, no-answer, failed.
      const status = dialStatus === 'completed' ? 'canceled' : (dialStatus || 'failed');
      upsertCall(callSid, { status }, { allowCreate: false });
    }
  }

  res.type('text/xml').send(twiml.toString());
};

// Call screening for forwarded legs: runs when a forward number answers.
// A human presses a key → bridge; silence (voicemail) → hang up that leg.
const screenHandler = (req, res) => {
  const twiml = new VoiceResponse();
  const parent = encodeURIComponent(String(req.query.parent || ''));
  const g = twiml.gather({
    numDigits: 1, timeout: 5, method: 'POST',
    action: webhookUrl(`/voice/screen/ok?parent=${parent}`),
  });
  g.say({ voice: 'alice', language: 'en-AU' },
    'Call for Jayce Tutoring. Press any key to accept.');
  twiml.hangup();   // no keypress → likely voicemail → release this leg
  res.type('text/xml').send(twiml.toString());
};

const screenOkHandler = (req, res) => {
  const twiml = new VoiceResponse();
  if (!req.body.Digits) twiml.hangup();   // defensive: no digits → don't bridge
  else markPickedUp(String(req.query.parent || ''), String(req.body.To || ''));
  res.type('text/xml').send(twiml.toString());
};

// statusCallback (event "answered") from the app leg or an unscreened forward.
const answeredHandler = (req, res) => {
  markPickedUp(String(req.query.parent || ''), String(req.body.To || ''));
  res.sendStatus(204);
};

// First pickup wins: mark the parent call answered and tell Missive who took it.
function markPickedUp(parentSid, to) {
  if (!isCallSid(parentSid)) return;
  const entry = history.find((c) => c.sid === parentSid);
  if (!entry || entry.direction !== 'inbound' || entry.answeredBy) return;
  if (entry.status !== 'ringing') return;
  const answeredBy = to.startsWith('client:') ? 'the JT Calls app' : sanePeer(toE164(to));
  upsertCall(parentSid, { status: 'answered', answeredBy }, { allowCreate: false });
  notifyMissivePickup(entry);
}

if (VALIDATE_TWILIO === 'true') {
  const sig = twilio.webhook({ authToken: TWILIO_AUTH_TOKEN });
  app.post('/voice', webhookKeyGuard, sig, voiceHandler);
  app.post('/voice/after', webhookKeyGuard, sig, afterHandler);
  app.post('/voice/screen', webhookKeyGuard, sig, screenHandler);
  app.post('/voice/screen/ok', webhookKeyGuard, sig, screenOkHandler);
  app.post('/voice/answered', webhookKeyGuard, sig, answeredHandler);
} else {
  app.post('/voice', webhookKeyGuard, voiceHandler);
  app.post('/voice/after', webhookKeyGuard, afterHandler);
  app.post('/voice/screen', webhookKeyGuard, screenHandler);
  app.post('/voice/screen/ok', webhookKeyGuard, screenOkHandler);
  app.post('/voice/answered', webhookKeyGuard, answeredHandler);
}

// ---------------------------------------------------------------------------
// Access control for everything below (UI, token, history, settings).
//
// Two ways in:
//  1. LOCAL: loopback socket, no X-Forwarded-* headers (proxies/tunnels always
//     add them), and a local Host header (defeats DNS-rebinding, where a
//     malicious page's domain resolves to 127.0.0.1 but Host carries their
//     domain). Local use never needs the password.
//  2. SESSION: hosted mode. APP_PASSWORD is set, the user logged in at
//     /login, and carries a signed HttpOnly session cookie.
// ---------------------------------------------------------------------------
const LOCAL_HOSTS = new Set([
  `localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`,
  'localhost', '127.0.0.1', '[::1]',
]);

function isLocalRequest(req) {
  const sock = req.socket.remoteAddress || '';
  const isLoopback = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
  const isTunneled = 'x-forwarded-for' in req.headers || 'x-forwarded-host' in req.headers;
  const hostOk = LOCAL_HOSTS.has(String(req.headers.host || '').toLowerCase());
  return isLoopback && !isTunneled && hostOk;
}

// Stateless signed sessions: value is "<expiryMs>.<hmac(expiryMs)>".
// Keyed on SESSION_SECRET + APP_PASSWORD, so changing the password
// invalidates every existing login.
function signSession(expStr) {
  return crypto.createHmac('sha256', `${SESSION_SECRET}|${APP_PASSWORD || ''}`)
    .update(String(expStr)).digest('base64url');
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// Key for the Missive sidebar panel. A cross-site iframe often can't use
// cookies at all (Safari blocks third-party cookies outright), so the panel
// authenticates with this key in its URL instead. Derived from existing
// secrets — nothing extra to configure, and it isn't the password itself.
const PANEL_KEY = crypto.createHmac('sha256', `${SESSION_SECRET}|${APP_PASSWORD || ''}`)
  .update('missive-panel').digest('hex').slice(0, 32);

function hasPanelKey(req) {
  const given = String(req.query.key || '');
  if (given.length !== PANEL_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PANEL_KEY));
}

function hasValidSession(req) {
  if (!APP_PASSWORD) return false;
  const raw = parseCookies(req).jt_session;
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot < 1) return false;
  const expStr = raw.slice(0, dot), sig = raw.slice(dot + 1);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expect = signSession(expStr);
  const a = Buffer.from(sig), b = Buffer.from(expect);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Login rate limit: 5 failures per IP per 15 minutes.
const loginFails = new Map();
function loginLimited(ip) {
  const now = Date.now();
  // Bounded cleanup so a flood of distinct IPs can't grow the Map forever.
  if (loginFails.size > 5000) {
    for (const [k, v] of loginFails) {
      if (!v.length || now - v[v.length - 1] > 15 * 60 * 1000) loginFails.delete(k);
    }
  }
  const arr = (loginFails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  loginFails.set(ip, arr);
  return arr.length >= 5;
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  if (!APP_PASSWORD) return res.status(403).json({ error: 'Remote access is disabled (no APP_PASSWORD set).' });
  const ip = req.ip || 'unknown';
  if (loginLimited(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const given = String((req.body && req.body.password) || '');
  if (!crypto.timingSafeEqual(sha(given), sha(APP_PASSWORD))) {
    loginFails.get(ip).push(Date.now());
    return res.status(401).json({ error: 'Wrong password.' });
  }
  const exp = Date.now() + 30 * 864e5;   // 30 days
  const https = req.secure || req.headers['x-forwarded-proto'] === 'https';
  // SameSite=None is required for the cookie to be sent inside Missive's
  // cross-site iframe. It needs Secure, so plain-HTTP dev falls back to Lax.
  // (CSRF is covered by the Origin check below, not by SameSite.)
  const sameSite = https ? 'None; Secure' : 'Lax';
  res.setHeader('Set-Cookie',
    `jt_session=${exp}.${signSession(exp)}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=2592000`);
  res.json({ ok: true });
});

// CSRF defence. The session cookie is SameSite=None (needed for Missive's
// iframe), so the browser would attach it to cross-site POSTs too. Requests
// from our own pages carry an Origin matching this host; a malicious site's
// would not. GETs are safe (no state change).
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.headers.origin;
  if (!origin) return next();   // curl/Twilio send none; those paths are gated elsewhere
  let host;
  try { host = new URL(origin).host; } catch { return res.status(403).send('Bad origin'); }
  if (host === req.headers.host) return next();
  res.status(403).send('Cross-origin request blocked');
});

// Public assets: the Twilio SDK bundle and ring tones. No user data in them,
// and the Missive panel needs them loadable without auth.
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/@twilio/voice-sdk/dist')));
app.use('/sounds', express.static(path.join(__dirname, 'public', 'sounds')));

app.use((req, res, next) => {
  if (isLocalRequest(req)) return next();
  if (hasPanelKey(req)) return next();
  if (hasValidSession(req)) return next();
  // API-ish endpoints fail hard; page requests bounce to the login screen.
  const isApi = req.path === '/token' || req.path.startsWith('/api');
  if (!isApi && req.method === 'GET' && req.accepts('html')) return res.redirect('/login');
  res.status(403).send('Forbidden');
});

app.post('/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'jt_session=; Path=/; HttpOnly; Max-Age=0');
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, 'public')));
// Serve the Twilio Voice SDK bundle locally (avoids CDN issues).
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/@twilio/voice-sdk/dist')));

// Missive sidebar integration page.
app.get('/missive', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'missive.html'));
});

app.get('/token', (req, res) => {
  res.json({ identity: CLIENT_IDENTITY, token: mintVoiceToken() });
});

app.get('/api/history', (req, res) => {
  res.json({ calls: [...history].reverse().slice(0, 200) });
});

// The app declined the ringing call — mark it so it isn't a "missed" alert.
app.post('/api/declined', (req, res) => {
  const entry = [...history].reverse().find(
    (c) => c.direction === 'inbound' && c.status === 'ringing',
  );
  if (entry) upsertCall(entry.sid, { status: 'declined' }, { allowCreate: false });
  res.json({ ok: true });
});

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.get('/api/settings', (req, res) => {
  res.json(settings);
});

app.post('/api/settings', (req, res) => {
  const cleaned = cleanForwardNumbers(req.body && req.body.forwardNumbers);
  if (!cleaned) {
    return res.status(400).json({
      error: `Numbers must be valid (e.g. 04xx xxx xxx) and within the dial allowlist (${DIAL_PREFIXES.join(', ')}).`,
    });
  }
  settings.forwardNumbers = cleaned;
  saveSettings();
  res.json(settings);
});

// Blocked numbers — add / remove one at a time so they never race the
// forward-list save above.
app.post('/api/blocked', (req, res) => {
  const body = req.body || {};
  if ('blockAnonymous' in body) {
    settings.blockAnonymous = Boolean(body.blockAnonymous);
    saveSettings();
    return res.json(settings);
  }
  const number = toE164(body.number);
  if (!/^\+[0-9]{6,15}$/.test(number)) {
    return res.status(400).json({ error: 'Enter a valid number (e.g. 04xx xxx xxx or +44…).' });
  }
  if (number === TWILIO_NUMBER) return res.status(400).json({ error: "That's your own Twilio number." });
  if (!blockedSet().has(number)) {
    if (settings.blockedNumbers.length >= BLOCK_CAP) {
      return res.status(400).json({ error: `Block list is full (${BLOCK_CAP} max).` });
    }
    const note = String(body.note || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60);
    settings.blockedNumbers.push({ number, note, addedAt: new Date().toISOString() });
    saveSettings();
  }
  res.json(settings);
});

app.delete('/api/blocked/:number', (req, res) => {
  const number = toE164(req.params.number);
  settings.blockedNumbers = settings.blockedNumbers.filter((b) => b.number !== number);
  saveSettings();
  res.json(settings);
});

app.get('/api/config', (req, res) => {
  res.json({
    twilioNumber: TWILIO_NUMBER,
    identity: CLIENT_IDENTITY,
    missive: Boolean(MISSIVE_API_TOKEN),
  });
});

// Bind 0.0.0.0 so the platform's proxy can reach the container (localhost-only
// binding is invisible from outside and shows up as a 502).
app.listen(PORT, '0.0.0.0', () => {
  discoverMissiveRoute();
  console.log(`\n  JT-Calls softphone → http://localhost:${PORT}`);
  console.log(`  Twilio number: ${TWILIO_NUMBER}  ·  client identity: ${CLIENT_IDENTITY}`);
  console.log(`  Dial allowlist: ${DIAL_PREFIXES.join(', ')}`);
  console.log(`  Missive missed-call posts: ${MISSIVE_API_TOKEN ? 'ON' : 'off (set MISSIVE_API_TOKEN to enable)'}`);
  console.log(`  Webhook secret: ${WEBHOOK_SECRET ? 'ON (console URLs need ?key=…)' : 'off (set WEBHOOK_SECRET to harden)'}`);
  console.log(`  Missive panel iFrame URL:  <your-public-url>/missive?key=${PANEL_KEY}`);
  console.log('  Expose with ngrok; point the TwiML App Voice URL and the number\'s');
  console.log('  "A call comes in" webhook at  <public-url>/voice\n');
});
