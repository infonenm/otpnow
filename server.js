/**
 * server.js — GetOTP Render Server v4.45.2
 *
 * VERSIONING: this server and the Android app version INDEPENDENTLY. There is
 * no single "GetOTP system version" — the app is far ahead because it changes
 * far more often. (This line named a specific app version and then went stale
 * by nine releases, which is the exact failure it was warning about. It does not
 * name one any more.) The one number that must agree is the one in
 * package.json, this header, and the startup log line below; they had drifted
 * to 4.5.0 / v4.5 / "v4.6" in three places, which made "which server is
 * actually deployed?" unanswerable from the logs.
 *
 * DEPENDENCIES: express, and firebase-admin for FCM push and — since 4.23.0 —
 * Firestore, which holds the durable config, the user table and the SMS
 * archive. This header said "ZERO external dependencies. No Firebase" for
 * several releases after that stopped being true.
 *
 * Firestore is read at boot and written on change. It is NEVER on the path from
 * an SMS to the dashboard or from /get to an OTP — test/firestore.test.js
 * asserts that by counting calls. Everything an OTP touches is in memory.
 *
 * Endpoints:
 *   POST /sms             → Receive SMS from Android app (API key auth, idempotent on msgId)
 *   GET  /get?number=X    → OTP fetch API
 *   GET  /api/settings    → Settings for Android app polling (API key auth)
 *   POST /api/login       → Dashboard login (password → token)
 *   GET  /api/messages    → All current SMS (dashboard token auth)
 *   GET  /api/stream      → SSE real-time stream (dashboard token auth)
 *   POST /api/toggle      → Toggle forwarding (dashboard token auth)
 *   POST /api/clear-log   → Clear forward log on devices (dashboard token auth)
 *   POST /api/test        → Send test message to devices (dashboard token auth)
 *   POST /api/fetch-latest → Ask devices to forward their newest SMS (token auth)
 *   POST /api/logout      → Revoke the caller's session token (token auth)
 *   POST /api/clear-all   → Delete all SMS (dashboard token auth)
 *   POST /api/filters     → Update filter rules (dashboard token auth)
 *   GET  /api/teach, POST /api/teach/test, /api/teach/apply, /api/teach/example/delete,
 *   POST /api/teach/unread/dismiss, /api/teach/suggestions/apply, /api/teach/suggestions/dismiss
 *                         → Teach from SMS: SMS + code part → verified pattern (admin)
 *   POST /api/auto-delete → Update auto-delete minutes (dashboard token auth)
 *   GET  /api/full-settings→ Full settings for dashboard (dashboard token auth)
 *   POST /api/register    → Device announces itself + its SIMs (API key)
 *   GET  /api/send/options, POST /api/send, GET /api/send/jobs, POST /api/send/cancel,
 *   POST /api/send/retry, POST /api/send/clear
 *                         → Send real SMS from a phone's SIM (token auth, scoped by role)
 *   POST /api/test → also wakes the phones; GET /api/test/status → who answered
 *   POST /api/keep-online, GET /api/keep-online → phones stay awake until turned off (admin)
 *   GET  /api/alerts → the admin's push alerts of the last 24 h (OTP Master)
 *   POST /api/alerts/clear → empty that list (admin)
 *   GET  /api/send/pull, POST /api/send/report → the phone's side of sending (API key)
 *   GET  /health          → Keepalive
 *   GET  /                → Dashboard
 */

const crypto  = require('crypto');
const express = require('express');

// firebase-admin 14 needs Node 22+ (server 4.44.0). On an older runtime FCM and
// Firestore fail at init — the OTP path itself keeps working (it never touches
// Firebase), so say it loudly instead of letting it look like a config error.
if (Number(process.versions.node.split('.')[0]) < 22) {
    console.error(`[server] Node ${process.versions.node} — this server needs Node 22+ (firebase-admin 14). `
        + 'Set NODE_VERSION=22 on Render (an old NODE_VERSION in the dashboard overrides package.json).');
}
const path    = require('path');
const store   = require('./lib/store');
const otp     = require('./lib/otp');
const fcm     = require('./lib/fcm');
const firestore = require('./lib/firestore');
const history   = require('./lib/history');
const outbox    = require('./lib/outbox');
const wake      = require('./lib/wake');
const keepOnline = require('./lib/keeponline');
const alerts     = require('./lib/alerts');
const move       = require('./lib/move');
const teach      = require('./lib/teach');
/** Random per process: lets a move refuse a target that is this same server. */
const SERVER_ID  = crypto.randomBytes(8).toString('hex');

// Initialize FCM (silent no-op if FIREBASE_SERVICE_ACCOUNT not set)
fcm.init();

// Durable config storage. init() is a no-op unless FIRESTORE_ENABLED is on.
// The LOAD below is deliberately not awaited: nothing may block the server
// from listening, so forwarding and fetching work from the first millisecond.
// See the deferred-extraction block in lib/store.js for the one window this
// leaves open and how it is closed without blocking.
firestore.init();
store.loadDurableConfig();
store.loadIdentity();
history.start();
// The SMS outbox (4.41.0): loads its queue from Firestore, never blocking.
outbox.start();
wake.setBroadcast(store.broadcast);
keepOnline.setBroadcast(store.broadcast);
// Push alerts to the admin's phone (OTP Master, 4.42.0).
outbox.setFailureHook(alerts.smsFailed);
alerts.start();
// "SMS not read" (4.43.0): a sender rule claimed a message and read no code.
// Listed for Teach, shown on the dashboard, and pushed to OTP Master when the
// message plausibly carried a code (not for a plain notice from that sender).
store.setUnreadHook((sms, rule, likely) => {
    const { entry } = teach.noteUnread(sms, rule);
    store.broadcast('teach_unread', { ref: entry.ref, rule: entry.rule, at: entry.at, likely: !!likely },
        { adminOnly: true });
    if (likely) alerts.smsUnread(rule);
});
// Auto-teach suggestions (4.44.0): when universal extracts a code from a sender
// with no specific rule, try to build a pattern and queue it as a one-click
// suggestion on the Teach dashboard.
store.setSuggestionHook((sms) => {
    if (!store.teachReady()) return;       // config not settled — skip quietly
    const code = sms.extractedCode;
    if (!code) return;
    const result = teach.trySuggestion(sms, code,
        store.getSettings().filters, store.getFilterExamples());
    if (!result) return;
    const s = result.suggestion;
    store.broadcast('teach_suggestion', {
        ref: s.ref, rule: s.rule, sender: s.sender, code: s.code,
        pattern: s.pattern, anchor: s.anchor, at: s.at
    }, { adminOnly: true });
    console.log(`[teach] Suggestion for "${s.rule}": ${JSON.stringify(s.pattern)} (anchor: ${s.anchor})`);
});

// A removed phone asks to come back, or was reinstalled (4.45.0): the Devices
// page refreshes, the dashboard shows a toast, and OTP Master gets a push.
store.users.setDeviceEventHook((ev) => {
    store.notifyDevicesChanged();
    store.broadcast('device_request', { type: ev.type, deviceId: ev.deviceId, name: ev.name,
                                        userName: ev.userName || '' }, { adminOnly: true });
    alerts.deviceEvent(ev);
});

const app = express();
// A JSON value such as {"toString": 1} makes String(value) THROW — found by
// fuzzing every route (review, 4.43.1): a 500 from /api/send/retry, /cancel,
// /report, /register, /set-url, /users… No real field has these names, so they
// are dropped while parsing, once, for every route.
const HOSTILE_KEYS = new Set(['toString', 'valueOf']);
app.use(express.json({ limit: '100kb', reviver: (k, v) => (HOSTILE_KEYS.has(k) ? undefined : v) }));

/**
 * Wrap an async route so a rejected promise becomes a normal Express error.
 *
 * =================================================================
 * WITHOUT THIS, ONE FAILURE TAKES THE WHOLE SERVICE DOWN.
 *
 * Express 4 does not catch rejections from an async handler, and
 * Node terminates the process on an unhandled rejection. /get and
 * every gateway alias are async, so a single unexpected throw
 * anywhere under them ends the process — losing every OTP held in
 * memory, dropping the dashboard, and forcing a cold start, which
 * on the free tier is measured in seconds. Verified by experiment,
 * not assumed.
 * =================================================================
 */
const asyncRoute = fn => (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

// Every endpoint the Payment Auto Fill userscript (v4.5+) calls. The last three
// were added in 4.44.5: the script calls /dutchbanglavisa (DBBL card OTP),
// /ific and /nagad, which were 404s here — the script read that as "no OTP
// yet". Setting GATEWAYS REPLACES this list, so list every name you need there.
const DEFAULT_GATEWAYS = { bkash: [], rocket: [], dgepayebl: [], dutchbanglavisa: [], ific: [], nagad: [] };

/**
 * Names a gateway alias may not take.
 *
 * Aliases are registered with app.get('/' + name) well ABOVE /health and the
 * static handler, so GATEWAYS={"health":[]} would quietly replace the keepalive
 * endpoint with an OTP fetcher — UptimeRobot would still get a 200 and you
 * would never know the check had stopped checking anything.
 */
const RESERVED_GATEWAY_NAMES = new Set(['get', 'sms', 'health', 'api']);

function parseGateways() {
    const raw = process.env.GATEWAYS;
    if (!raw) return DEFAULT_GATEWAYS;
    try {
        const parsed = JSON.parse(raw);
        const out = {};
        for (const [name, tokens] of Object.entries(parsed)) {
            if (!/^[a-z0-9_-]{1,32}$/i.test(name)) {
                console.warn(`[server] Ignoring invalid gateway name: ${name}`);
                continue;
            }
            if (RESERVED_GATEWAY_NAMES.has(name.toLowerCase())) {
                console.warn(`[server] Ignoring reserved gateway name "${name}" — `
                    + `it would shadow the real /${name.toLowerCase()} endpoint`);
                continue;
            }
            out[name] = Array.isArray(tokens) ? tokens.map(String) : [];
        }
        return Object.keys(out).length ? out : DEFAULT_GATEWAYS;
    } catch (e) {
        console.warn(`[server] GATEWAYS is not valid JSON, using defaults: ${e.message}`);
        return DEFAULT_GATEWAYS;
    }
}

const GATEWAYS = parseGateways();
const GATEWAY_PATHS = new Set(Object.keys(GATEWAYS).map(n => '/' + n));


// ─── Security headers ───────────────────────────────────────────
//
// A CSP is the second line under output escaping: even if a future template
// forgets esc(), an injected <script> has no source it is allowed to run from.
// 'unsafe-inline' is required because the dashboard is one self-contained file
// with inline styles and handlers — tightening that means splitting the file,
// which is a bigger change than it looks and is noted as an open item.
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline'; " +
        "style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; " +
        "connect-src 'self'; " +
        "frame-ancestors 'none'; " +   // clickjacking: nothing may frame this
        "base-uri 'none'; " +          // an injected <base> cannot redirect loads
        "form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');   // keeps ?token= out of Referer
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
});

// ─── CORS ───────────────────────────────────────────────────────
//
// The wildcard stays ONLY for the fetch paths the userscript uses from other
// origins (payment.bkash.com and friends). The dashboard API must not be
// wildcarded: with credentials in headers rather than cookies a wildcard is not
// directly exploitable, but it invites any page to probe these endpoints, and
// nothing legitimate calls them cross-origin.
app.use((req, res, next) => {
    const isFetchPath = req.path === '/get' || GATEWAY_PATHS.has(req.path);
    if (isFetchPath || req.path === '/health') {
        res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Vary', 'Origin');
    // X-Get-Key was missing while .env.example advertised it as an alternative
    // to ?key= — harmless for GM_xmlhttpRequest, broken for a browser fetch.
    res.setHeader('Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Api-Key, X-Get-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// ─── Shutting down: no new writes ───────────────────────────────
//
// shutdown() saves what is pending and exits. A change accepted AFTER that save
// — a phone's send report, a dashboard edit, a register — was answered 200 and
// then lost with the process: a report lost that way made a sent SMS end
// "unknown" and invited a Retry that sends it twice (audit, 4.42.1). /sms has
// refused since 4.29; every other change now does too. 503 + Retry-After is
// "try again" to the phone, and the new instance takes it. Reads (/get
// included) keep working until the very end.
app.use((req, res, next) => {
    if (!shuttingDown) return next();
    const changes = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    // A pull hands a job to a phone — a change, though it is a GET.
    if (changes || req.path === '/api/send/pull') {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: 'Server restarting — retry' });
    }
    next();
});

// ─── Held phone checks follow every dashboard change (4.45.2) ────
//
// Any change made through the API — a toggle, an override, a command, a
// removal, a move, a username push, an SMS queued — answers the held
// /api/settings checks of the phones it affects, the moment the request
// finishes. One rule here instead of a call in forty routes, so a route added
// later cannot forget it. Phones whose state did not change keep waiting (each
// held check compares its own payload). /sms is left out: it changes nothing a
// phone is told, and it is the busiest path.
app.use((req, res, next) => {
    if (req.method === 'POST' && req.path !== '/sms') {
        res.on('finish', () => { if (settingsHold.size() > 0) setImmediate(settingsHold.check); });
    }
    next();
});

// ─── Auth middleware ────────────────────────────────────────────

/**
 * Constant-time comparison of two secrets of any length.
 *
 * requireApiKey used a plain !== while every other secret here (the dashboard
 * password, GET_KEY) was compared in constant time. Hashing first gives both
 * sides a fixed length, so differing lengths neither throw nor short-circuit.
 */
function secretEquals(given, expected) {
    const a = crypto.createHash('sha256').update(String(given)).digest();
    const b = crypto.createHash('sha256').update(String(expected)).digest();
    return crypto.timingSafeEqual(a, b);
}

function requireApiKey(req, res, next) {
    const key = req.headers['x-api-key'] || '';
    const expected = process.env.API_KEY || '';
    if (!expected) return next();   // dev mode: no key configured
    if (!secretEquals(key, expected)) return res.status(401).json({ error: 'Unauthorized' });
    next();
}

/**
 * Auth for the OTP fetch endpoint.
 *
 * SEPARATE from API_KEY on purpose. API_KEY authorises a device to POST SMS and
 * is also the HMAC secret behind the dashboard token, so handing it to every
 * fetching script would mean one leaked script grants both. GET_KEY does one
 * thing and can be rotated on its own.
 *
 * OPT-IN: if GET_KEY is unset the endpoint behaves exactly as it does today.
 * Deploy, confirm nothing broke, add the env var, then update the scripts.
 *
 * Cost: one SHA-256 pair. No round trip, no lookup, nothing measurable.
 *
 * Uses secretEquals (hash-then-compare) instead of a length pre-check +
 * raw timingSafeEqual. The old path leaked the key's LENGTH through timing:
 * a wrong-length guess was rejected faster than a right-length one, letting
 * an attacker learn how long GET_KEY is before guessing its value.
 * secretEquals hashes both sides to 32 bytes first, so neither length nor
 * value leaks through timing. Same approach requireApiKey already uses.
 */
function requireGetKey(req, res, next) {
    const expected = process.env.GET_KEY || '';
    if (!expected) return next();
    const given = req.query.key || req.headers['x-get-key'] || '';
    if (!secretEquals(given, expected)) {
        return res.status(401).json({ success: false, otp: '', error: 'Unauthorized' });
    }
    next();
}

/**
 * Any signed-in caller. The session is attached to the request so every route
 * below can scope what it returns without re-deriving who is asking.
 *
 * getSession() re-checks that the account is still active on EVERY request, so
 * deactivating someone takes their controls away mid-session rather than at
 * token expiry. That check is a Map lookup — users are held in memory and
 * Firestore is never consulted on a request path.
 */
function requireToken(req, res, next) {
    // HEADER ONLY. ?token= used to be accepted for every endpoint because the
    // SSE stream needed it; the stream now uses a single-use ticket instead, so
    // a long-lived session token never appears in a URL — or in a proxy log.
    const auth  = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const session = store.getSession(token);
    if (!session) return res.status(401).json({ error: 'Unauthorized' });
    req.session = session;
    next();
}

/** Admin only. User management, device assignment, and anything fleet-wide. */
function requireAdmin(req, res, next) {
    requireToken(req, res, () => {
        if (req.session.role !== 'admin') {
            return res.status(403).json({ error: 'Admin only' });
        }
        next();
    });
}


// ═════════════════════════════════════════════════════════════════
// ANDROID APP ENDPOINTS
// ═════════════════════════════════════════════════════════════════

// 1. RECEIVE SMS — from RenderForwarder on Android
//
// THE SERVER IS THE FINAL WORD ON THE OFF SWITCH.
//
// When forwarding is off on the dashboard, a message that arrives here is NOT
// stored — not in smsMap, not in numberMap, not broadcast to the dashboard. The
// device is supposed to have stopped sending already, but "supposed to" is not
// a guarantee: a phone that is asleep, offline, force-stopped or simply hasn't
// received the command yet will keep pushing. Enforcing it here means OFF means
// off from the moment you press it, whatever any device believes.
//
// The reply is 200, not an error, ON PURPOSE. A 4xx would make the app's queue
// treat this as a failure and retry the same message for the next ten passes;
// a 5xx would do the same and blame the server. This is not a failure — it is a
// message we deliberately declined, so the device should consider it done and
// move on.
//
// Every reply also carries globalForwarding. That makes each push a free sync
// point: a device that missed the OFF command learns it from the very next SMS
// it forwards, with no extra request and no extra latency. (It cannot deliver an
// ON that way — a device that is off sends nothing — which is why the alarm
// chain and the worker still exist.)
app.post('/sms', requireApiKey, (req, res) => {
    // Shutting down: refuse rather than accept. A 200 here would make the phone
    // mark the message delivered, and this process is about to exit with it in
    // memory. 503 is classified RETRY by the app, so the queue re-sends it to
    // the new instance — the same thing that happened before shutdown was
    // graceful, when the process simply died and the push failed.
    if (shuttingDown) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: 'Server restarting — retry' });
    }
    const { sender, recipient, message, arrivedAt, deviceId, msgId, installId } = req.body || {};
    if (!sender || !message) {
        return res.status(400).json({ error: 'Missing sender or message' });
    }
    // Before the forwarding decision: a REINSTALLED removed phone is no longer
    // removed, and its first SMS must not be declined as if it were.
    if (deviceId) store.users.noteInstall(deviceId, installId);

    // PER DEVICE, not global: a user may have turned their own phones back on
    // for a bounded window while the global switch is off. Same function the
    // app is answered with below, so enforcement and instruction cannot differ.
    if (!store.forwardingFor(deviceId)) {
        // WHY it was declined changes what the device should do about it. A
        // removed device must LOCK, not merely switch off — otherwise the next
        // poll that reports globalForwarding:true would turn it straight back
        // on, because convergence is level-triggered by design.
        const revoked = store.users.isRevoked(deviceId);
        console.log(`[server] Declined SMS from ${sender} — `
            + (revoked ? `device ${deviceId} has been removed` : 'forwarding is OFF'));
        // Declined, but the phone DID answer a Test: it is awake.
        if (deviceId && !revoked && sender === 'GetOTP-Test') wake.noteAnswer(deviceId, 'test');
        // globalRaw travels with EVERY state the app is told, not just the poll.
        // Sending only the effective value made an override look like an admin
        // toggle — see the note on globalRaw in /api/settings.
        return res.json({ success: true, ignored: true,
                          globalForwarding: false,
                          revoked,
                          globalRaw: store.isForwardingEnabled() });
    }

    if (deviceId) store.users.touchDevice(deviceId);
    // msgId is the phone's deterministic id for this SMS. Absent on an older
    // app, which is simply not deduplicated — exactly today's behaviour.
    const result = store.addSms(sender, recipient || 'Unknown', message,
                                arrivedAt || Date.now(), deviceId, msgId);
    // A Test message is that phone answering a Test (any app version).
    if (deviceId && sender === 'GetOTP-Test') wake.noteAnswer(deviceId, 'test');
    // `duplicate` is reported but the status stays 200 and `success` stays true,
    // deliberately: this is a message the server already HAS, so the device must
    // mark its row delivered and stop. Anything else would send it round again.
    res.json({ success: true, id: result.id, code: result.code || null,
               duplicate: !!result.duplicate,
               globalForwarding: true, globalRaw: store.isForwardingEnabled() });
});

// 2. OTP FETCH API — replaces Cloudflare Worker + Apps Script 2
//
// TWO MODES:
//
//   GET /get?number=X            immediate. Returns whatever is there right now.
//                                Unchanged from every previous version.
//
//   GET /get?number=X&wait=20    long-poll. Holds the connection open for up to
//                                20 seconds and answers THE INSTANT the SMS
//                                arrives — no polling interval in the middle.
//
// The second mode is the single biggest latency win available here. A script
// polling once a second adds 500 ms on average waiting for its own next tick;
// that is more than the phone, the network and this server put together. With
// wait=, the request is already parked when the SMS lands and the OTP goes out
// on a connection that is already open.
//
// Long-poll consumes through exactly the same getOtp() path, so consume-on-read,
// supersede and the dashboard update are identical. wait=0 (or omitted) is the
// old behaviour byte for byte.
const MAX_WAIT_SECONDS = 25;   // stays under proxy idle limits; clients re-ask

app.get('/get', requireGetKey, asyncRoute((req, res) => serveOtp(req, res, undefined)));


// 3. SETTINGS FOR APP POLLING — replaces Firebase RTDB listeners
//
// This is the SECOND CARRIER for every dashboard command, not a legacy leftover:
//   globalForwarding  the device converges on this level-triggered, every poll
//   clearLogTs        one-shot, de-duplicated against FCM by timestamp
//   testMessageTs     ditto
//
// The two timestamps are the same values passed to fcm.send() below, which is
// exactly what lets the app run each command once no matter which carrier gets
// there first. Do not remove them because "FCM handles that" — FCM is absent
// after a force-stop and on devices without Play Services, and Test Message is
// the button you press precisely when FCM is the thing that is broken.
app.get('/api/settings', requireApiKey, (req, res) => {
    // Presence, from the poll the app already makes. No new mechanism, no new
    // request — this is what answers "which phones are alive?" on the dashboard.
    if (req.query.deviceId) {
        store.users.noteInstall(req.query.deviceId, req.query.installId);
        store.users.touchDevice(req.query.deviceId);
        // Which dashboard Clear Log this phone has actually carried out — the
        // dashboard shows "log cleared" / "pending" per device from this.
        if (req.query.clearedTs) store.users.noteCleared(req.query.deviceId, req.query.clearedTs);
        // The newest dashboard Test this phone woke up for (app 4.37.0).
        if (Number(req.query.wokeTs) > 0) wake.noteAnswer(req.query.deviceId, 'woke', Number(req.query.wokeTs));
        // Keep online (app 4.37.0): is it holding the phone awake, and may it
        // (battery "Unrestricted")? Absent from an older app.
        if (req.query.keepOnline !== undefined) {
            keepOnline.noteReport(req.query.deviceId, req.query.keepOnline === '1', req.query.battExempt === '1');
        }
    }

    const deviceId = req.query.deviceId;
    const payload = settingsPayload(deviceId);
    const v = settingsVersion(payload);

    // ═════════════════════════════════════════════════════════════
    // HELD CHECK (server 4.45.2, app 4.40.2) — the instant carrier.
    //
    // A phone that sends `wait` (seconds) and the `v` of the answer it already
    // has is held here until something for THIS phone changes — a toggle, an
    // override, a command, a removal, a move, a username push, an SMS job — or
    // the wait runs out. It is then answered with the full, current payload,
    // exactly as a plain check would be. So the dashboard reaches the phone in
    // about a second, by a connection the PHONE opened: no push service in the
    // middle for a battery manager to delay. FCM stays as the second carrier.
    //
    // Without `wait` (an older app, the worker, the alarm, the FCM signal
    // handlers) nothing changes: answered at once, byte for byte as before
    // plus two fields an older app ignores (`v`, `hold`).
    // ═════════════════════════════════════════════════════════════
    const wait = Math.min(Math.max(parseInt(req.query.wait, 10) || 0, 0), SETTINGS_MAX_WAIT_S);
    if (wait > 0 && deviceId && req.query.v === v && settingsHold.canPark(deviceId)) {
        return settingsHold.park(req, res, deviceId, v, wait);
    }
    // `hold` = how long the server would hold this phone's next check (0 = it
    // will not: an older server sends nothing, a full table sends 0). The app
    // asks again AT ONCE only when it is > 0; otherwise it waits its 30 s —
    // so a refusal can never become a tight loop.
    res.json(Object.assign(payload, {
        v, hold: (deviceId && settingsHold.canPark(deviceId)) ? SETTINGS_MAX_WAIT_S : 0 }));
});

/**
 * Everything a phone is told on a check. PURE: no presence, no reports — those
 * happen once, when the request arrives (above). Recomputed when a held check
 * is answered, so it is always the state at the moment of answering.
 */
function settingsPayload(deviceId) {
    const cmds = store.commandsFor(deviceId);
    const pushName = store.usersEnabled() ? store.users.pendingUsernameFor(deviceId) : null;

    // Computed ONCE, used once. Each of these was computed twice — once to
    // check truthiness, once to get the value — on every 30-second poll from
    // every phone. move.forDevice and outbox.dueCount iterate their whole map;
    // keepOnline.forDevice is a lookup but the closure was recreated twice.
    const deviceKeepOnline = deviceId && keepOnline.forDevice(deviceId);
    const deviceMove       = move.forDevice(deviceId, id => store.users.ownerOf(id));
    const deviceDueCount   = store.usersEnabled() ? outbox.dueCount(deviceId) : 0;

    return {
        // The EFFECTIVE answer for this device — what it should DO.
        globalForwarding: store.forwardingFor(deviceId),
        // ...and the RAW global switch, which is what a "dashboard transition"
        // means. The app used to see only the effective value and treat every
        // change of it as an admin toggle, so a user starting or expiring their
        // own override silently cleared a deliberate local opt-out on their
        // phones. Two meanings, two fields.
        globalRaw:        store.isForwardingEnabled(),
        // The phone has been removed on the dashboard. Carried on the poll as
        // well as on the /sms reply because a locked device stops sending, so
        // the /sms carrier goes quiet the moment it works — this is the one
        // that keeps telling it, and the one that tells a device that was
        // already idle when it happened.
        revoked:          store.users.isRevoked(deviceId),
        // A removed phone's ask to come back (4.45.0): {status:'pending'|'denied', ref}
        // or null. The poll carries the admin's Deny to the phone, which then
        // forgets the username; Approve shows as revoked:false above.
        deviceRequest:    store.usersEnabled() ? store.users.requestStatusFor(deviceId) : null,
        // Per device: the newer of the broadcast timestamp and this owner's.
        // RemoteCommands already de-duplicates by timestamp, so targeting
        // needed no app change at all.
        clearLogTs:       cmds.clearLogTs,
        testMessageTs:    cmds.testMessageTs,
        // Third one-shot. The poller is the carrier that survives a phone with
        // no Play Services, so a command that only rode FCM would silently not
        // work on exactly the devices most likely to have missed the SMS.
        fetchLatestTs:    cmds.fetchLatestTs,
        // "Push to all phones" is carried by this poll (4.42.0): an app that
        // sees this treats a set_url push only as a signal to poll — so a move
        // stopped or replaced here is never applied from a late push.
        moveCarrier:      true,
        // This server instance, so a move can refuse "moving" to itself.
        serverId:         SERVER_ID,
        // The server's clock, so the app can tell how OLD each one-shot above
        // is without trusting its own clock. FCM drops a one-shot after two
        // minutes; the poll carrier had no such limit, so a phone that had been
        // offline for twenty minutes ran a twenty-minute-old Test or Get Latest
        // the moment it reconnected. The app applies the same two minutes.
        serverTime:       Date.now(),
        // Keep online (4.41.3): { on, ts } for THIS phone. The phone holds a
        // short lease renewed by each poll — see lib/keeponline.js. Omitted
        // until the switch is used, so an older app and an unused switch see
        // exactly what they saw before.
        ...(deviceKeepOnline ? { keepOnline: deviceKeepOnline } : {}),
        // A username the admin pushed to THIS phone, until the phone confirms it
        // by registering with it. The poll is the carrier that survives a phone
        // without Play Services; FCM (device_<id> topic) is the fast one.
        ...(pushName ? { pushUsername: pushName } : {}),
        // SMS queued for THIS phone that it may pull now (4.41.0). The carrier
        // for a phone FCM cannot reach; omitted when there is nothing to send.
        // A pending "Push to all phones" (4.42.0): repeated on every poll until
        // the phone has moved (app 4.38.0 applies it once per ts).
        ...(deviceMove ? { moveTo: deviceMove } : {}),
        ...(deviceDueCount > 0 ? { sendDue: deviceDueCount } : {}),
        // OMITTED when unconfigured, rather than sent as [].
        //
        // The app treats an empty list as "not configured" and allows any host —
        // deliberately, so an older server that sends no list cannot brick a
        // phone. But this endpoint sent an explicit [] whenever the list was
        // unset OR users were switched off, which is indistinguishable from
        // that, and it also CLEARED a list a phone had already been given. So
        // turning USERS_ENABLED off silently un-configured every phone.
        //
        // Absent = "I have nothing to say, keep what you have".
        // Present = "this is the list, enforce it".
        ...(store.usersEnabled() && store.users.getAllowedHosts().length
              ? { allowedHosts: store.users.getAllowedHosts() } : {}),
        // Which user owns this device, so the app can join that FCM topic and
        // admin targeting can reach some phones and not others.
        userId:           (store.usersEnabled() && deviceId
                           && store.users.ownerOf(deviceId) !== store.users.ADMIN_ID)
                              ? store.users.ownerOf(deviceId)
                              : ''
    };
}

/** Identity of a payload for the held check. serverTime is left out: it changes every call. */
function settingsVersion(payload) {
    const copy = Object.assign({}, payload);
    delete copy.serverTime;
    return crypto.createHash('sha1').update(JSON.stringify(copy)).digest('hex').slice(0, 16);
}

/**
 * Up to this long a check is held. Same ceiling as /get?wait=: under the proxy's
 * idle limits, and the phone asks again the moment it is answered.
 */
const SETTINGS_MAX_WAIT_S = 25;

const settingsHold = (() => {
    /** Two per phone: one check in flight, and the next one starting as it is answered. */
    const PER_DEVICE = 2;
    const MAX = Math.max(100, parseInt(process.env.MAX_SETTINGS_HOLDS || '2000', 10) || 2000);
    const parked = new Set();          // { deviceId, v, res, timer }
    const perDevice = new Map();
    let ticker = null;

    function canPark(deviceId) {
        return !shuttingDown && parked.size < MAX && (perDevice.get(deviceId) || 0) < PER_DEVICE;
    }

    function park(req, res, deviceId, v, waitS) {
        const h = { deviceId, v, res, timer: null, waitS };
        parked.add(h);
        perDevice.set(deviceId, (perDevice.get(deviceId) || 0) + 1);
        h.timer = setTimeout(() => answer(h), waitS * 1000);
        res.on('close', () => drop(h));
        // Time-based changes (an override running out, a send window opening)
        // have no event of their own: a light tick re-checks while anything waits.
        if (!ticker) { ticker = setInterval(check, 1000); ticker.unref(); }
    }

    function drop(h) {
        if (!parked.delete(h)) return false;
        clearTimeout(h.timer);
        const n = (perDevice.get(h.deviceId) || 1) - 1;
        if (n > 0) perDevice.set(h.deviceId, n); else perDevice.delete(h.deviceId);
        if (parked.size === 0 && ticker) { clearInterval(ticker); ticker = null; }
        return true;
    }

    /** Answer with the CURRENT state — the same payload a plain check gets. */
    function answer(h) {
        if (!drop(h)) return;
        if (h.res.headersSent || h.res.writableEnded) return;
        try {
            const payload = settingsPayload(h.deviceId);
            // hold = how long this one was allowed to wait: >0 tells the phone the
            // server holds checks, so it may ask again at once.
            h.res.json(Object.assign(payload, { v: settingsVersion(payload), hold: h.waitS }));
        } catch (e) {
            console.error('[server] held settings answer failed:', e && e.message);
            try { h.res.status(500).json({ error: 'Internal error' }); } catch (_) { /* gone */ }
        }
    }

    /** Answer every held check whose state changed. Cheap: a few lookups per phone. */
    function check() {
        for (const h of Array.from(parked)) {
            let now;
            try { now = settingsVersion(settingsPayload(h.deviceId)); }
            catch (e) { now = null; }
            if (now !== h.v) answer(h);
        }
    }

    /** Shutting down: answer everyone now, so phones reconnect to the next instance. */
    function releaseAll() { for (const h of Array.from(parked)) answer(h); }

    return { canPark, park, check, releaseAll, size: () => parked.size };
})();


// 2b. GATEWAY ALIASES — /bkash, /rocket, /dgepayebl …
//
// =================================================================
// WHY THESE EXIST
//
// The Payment Auto Fill userscript calls /bkash?number=X,
// /rocket?number=X and /dgepayebl?number=X. Those names come from a
// different server; on this one they were plain 404s, so the script
// received an HTML error page, JSON.parse threw, and it silently
// retried twenty times over a minute before giving up. It looked
// like "the OTP never arrived".
//
// Rather than edit a script that holds card details, the endpoints
// exist here. Each is /get with an optional SENDER SCOPE.
//
// SCOPES ARE EMPTY BY DEFAULT, ON PURPOSE. An empty scope behaves
// exactly like /get — the latest OTP for that number, whoever sent
// it — so this works immediately without me guessing sender IDs I
// cannot see. Once you know the real ones (they are on the
// dashboard next to each message), set GATEWAYS and each alias will
// only answer with an OTP from its own gateway.
//
//   GATEWAYS={"bkash":["bkash"],"rocket":["rocket","16216"],
//             "dgepayebl":["DGePay"]}
//
// A scoped alias never consumes an OTP that is not its own, so two
// gateways polling the same SIM cannot steal from each other.
// =================================================================


/** Shared by /get and every gateway alias — one implementation of the fetch. */
async function serveOtp(req, res, senderTokens) {
    const number = req.query.number;
    if (!number) return res.json({ success: false, otp: '', error: 'Missing number' });

    let otp = store.getOtp(number, senderTokens);
    if (otp) return res.json({ success: true, otp });

    const wait = Math.min(Math.max(parseInt(req.query.wait, 10) || 0, 0), MAX_WAIT_SECONDS);
    if (wait === 0) return res.json({ success: false, otp: '' });

    // No long-poll slot for this caller. Say so instead of parking, because
    // waitForOtp would refuse to park and resolve INSTANTLY — and the reply
    // below would then claim `timedOut` after zero milliseconds, which a client
    // reads as "I waited 25 s and nothing came" and answers by asking again
    // immediately. That turns saturation into a tight loop against a server
    // that is already saturated. `busy` is a different fact and deserves a
    // different word: back off, do not treat it as "no OTP yet".
    //
    // The NUMBER is passed so the per-number cap gets the same answer. A cap
    // that refused to park but still reported `timedOut` would recreate the
    // tight loop it exists to prevent, on exactly the number already causing it.
    if (store.waitersFull(number)) {
        console.warn('[server] No long-poll slot — answering busy rather than parking');
        return res.json({ success: false, otp: '', busy: true });
    }

    let clientGone = false;
    res.on('close', () => { clientGone = true; });

    otp = await store.waitForOtp(number, wait * 1000, (cancel) => {
        res.on('close', cancel);
    }, senderTokens);

    if (clientGone) {
        if (otp) store.unconsume(number, otp);
        return;
    }
    if (otp) return res.json({ success: true, otp });
    return res.json({ success: false, otp: '', timedOut: true });
}

for (const [name, tokens] of Object.entries(GATEWAYS)) {
    app.get('/' + name, requireGetKey, asyncRoute((req, res) => serveOtp(req, res, tokens)));
    console.log(`[server] Gateway alias /${name}`
        + (tokens.length ? ` scoped to sender ${JSON.stringify(tokens)}` : ' (any sender)'));
}


// ═════════════════════════════════════════════════════════════════
// DASHBOARD ENDPOINTS
// ═════════════════════════════════════════════════════════════════

// Login — password from env var, returns session token
//
// BACK-OFF ON FAILURE. (This comment used to justify itself with "the token
// never expires and cannot be revoked" — true of the old derived token, false
// since sessions became random and expiring. The back-off is still the right
// control for a different reason: the password itself does not rotate, and this
// endpoint is the only thing standing in front of it.) Each failure delays the NEXT
// failed answer, doubling to a five-second ceiling, which turns a feasible
// online brute force into an infeasible one.
//
// Deliberately global rather than per-IP: an attacker rotating addresses would
// walk straight past a per-IP counter, and Render sits behind a proxy so the
// address is not trustworthy anyway. The delay applies ONLY to wrong passwords,
// so it can never lock you out — the correct password answers immediately no
// matter how many failures preceded it.
let loginFailures = 0;
const LOGIN_MAX_DELAY_MS = 5000;

/**
 * PARALLEL GUESSING (audit 4.42.1, corrected by its review).
 *
 * The back-off delayed each failure on its OWN timer, so 500 guesses sent at
 * once all came back within 5 s — ~100 a second. Now failures are answered ONE
 * AFTER ANOTHER (nextFailAt): however many arrive together, wrong answers come
 * out at most one per back-off delay. A queue longer than FAIL_QUEUE_MAX_MS is
 * refused with 429 at once rather than held open.
 *
 * Only FAILURES queue. A correct password is answered immediately whatever is
 * queued — the first version capped every attempt before checking it, so ten
 * wrong passwords in flight locked the real admin out.
 *
 * The paths that HASH a password (user sign-in, enrollment) also have a cap on
 * how many hashes run at once: the worker pool is small, and 500 parallel
 * attempts each hashed first. The admin check is a cheap compare — never capped.
 */
let nextFailAt = 0;
const FAIL_QUEUE_MAX_MS = 30_000;
let hashing = 0;
const HASHING_MAX = 8;

/** Run a password-hashing check, or answer 429 when too many are running. */
async function withHashSlot(res, fn) {
    if (hashing >= HASHING_MAX) {
        res.status(429).json({ error: 'Too many sign-in attempts — wait a few seconds and try again' });
        return { refused: true };
    }
    hashing++;
    try { return { value: await fn() }; }
    finally { hashing--; }
}

/** @return false if the queue is too long — answer 429 instead of waiting. */
async function holdFailure(delay) {
    const now = Date.now();
    const at = Math.max(now, nextFailAt) + delay;
    if (at - now > FAIL_QUEUE_MAX_MS) return false;
    nextFailAt = at;
    await new Promise(r => setTimeout(r, at - now));
    return true;
}

// Logout: kill the token server-side. Previously the client simply forgot it,
// so a copied token stayed valid forever.
app.post('/api/logout', requireToken, (req, res) => {
    const h = req.headers.authorization || '';
    store.revokeToken(h.startsWith('Bearer ') ? h.slice(7) : '');
    res.json({ success: true });
});

app.post('/api/login', asyncRoute(async (req, res) => {
    const { password, username } = req.body || {};
    if (!password) return res.status(400).json({ error: 'Missing password' });

    // username absent = admin, which is exactly today's behaviour. Only a
    // user sign-in hashes; it waits for a slot (see withHashSlot).
    let token;
    if (username) {
        const r = await withHashSlot(res, () => store.login(password, username));
        if (r.refused) return;
        token = r.value;
    } else {
        token = await store.login(password, username);
    }
    if (!token) {
        const delay = Math.min(100 * Math.pow(2, loginFailures), LOGIN_MAX_DELAY_MS);
        loginFailures++;
        console.warn(`[server] Failed dashboard login #${loginFailures} — delaying ${delay}ms`);
        if (!await holdFailure(delay)) {
            return res.status(429).json({ error: 'Too many sign-in attempts — wait a few seconds and try again' });
        }
        return res.status(401).json({ error: 'Wrong password' });
    }

    if (loginFailures > 0) {
        console.log(`[server] Dashboard login OK after ${loginFailures} failed attempt(s)`);
        loginFailures = 0;
    }
    const session = store.getSession(token);
    res.json({ token, role: session.role, userId: session.userId });
}));

// First login: set a password with the one-time enrollment code.
//
// Without a code an account that has no password yet belongs to whoever reaches
// it first — a username is not a secret. Deliberately unauthenticated, because
// the code IS the authentication, and deliberately not saying whether the user
// exists, so it cannot be used to enumerate accounts.
let enrollFailures = 0;

// usersGate FIRST, and that order matters. With USERS_ENABLED off, loadIdentity
// never runs and isLoaded() is false — so putting the identity guard first would
// answer 503 "still loading" for a feature that is switched off and will never
// load. The flag question has to be settled before the readiness one. usersGate
// says exactly what the inline check here used to.
app.post('/api/set-password', usersGate, requireIdentityLoadedForEnroll,
         asyncRoute(async (req, res) => {
    const { username, code, password } = req.body || {};
    const slot = await withHashSlot(res, () => store.users.setPassword(username, code, password));
    if (slot.refused) return;
    const r = slot.value;

    if (!r.ok) {
        // Same back-off as /api/login, and for the same reason: an enrollment
        // code is eight characters and grants a real account. This endpoint is
        // unauthenticated by design — the code IS the authentication — so it was
        // the one guessable door with nothing in front of it.
        //
        // Only a FAILURE is delayed, so a legitimate enrollment is never slowed
        // however many attempts preceded it.
        const delay = Math.min(100 * Math.pow(2, enrollFailures), LOGIN_MAX_DELAY_MS);
        enrollFailures++;
        console.warn(`[server] Failed enrollment #${enrollFailures} — delaying ${delay}ms`);
        if (!await holdFailure(delay)) {
            return res.status(429).json({ error: 'Too many attempts — wait a few seconds and try again' });
        }
        return res.status(400).json({ error: r.error });
    }
    enrollFailures = 0;
    res.json({ success: true });
}));

// All current messages
app.get('/api/messages', requireToken, (req, res) => {
    // Scoped SERVER-SIDE. A user must not receive another user's messages and
    // have the browser hide them.
    res.json({ messages: store.getSmsFor(req.session.userId) });
});

// SSE real-time stream
// One ticket, one stream, thirty seconds.
app.get('/api/stream-ticket', requireToken, (req, res) => {
    res.json({ ticket: store.issueStreamTicket(req.session) });
});

app.get('/api/stream', (req, res) => {
    const session = store.redeemStreamTicket(req.query.ticket);
    if (!session) return res.status(401).json({ error: 'Invalid or expired stream ticket' });
    store.addSSEClient(res, session);
});

// Toggle forwarding
// GLOBAL settings are ADMIN ONLY, and this is enforced here rather than by
// hiding a button. Any signed-in user could previously change the OTP filters,
// the auto-delete window and the global forwarding switch — one user breaking
// extraction for everybody. A user's own controls (their messages, their
// override, commands aimed at their own phones) stay open to them.
app.post('/api/toggle', requireAdmin, (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be boolean' });
    const ts = Date.now();
    store.setGlobalForwarding(enabled);

    // A GLOBAL "disable" GOES TO EVERY DEVICE, INCLUDING ONES WITH A LIVE
    // OVERRIDE — and the app's response is to stop handing SMS to the queue at
    // all, so messages in that window are DROPPED, not delayed. The override is
    // documented as running its own clock; for up to 30 seconds it did not.
    //
    // So when any override is live, the broadcast push is skipped. Every device
    // still converges: the poller answers with the effective state for THAT
    // device within 30s, and until then the server declines and stores nothing,
    // so an ordinary user loses no message either — they simply keep pushing
    // into a refusal for a little longer.
    const live = Object.keys(store.listOverrides());
    if (enabled || live.length === 0) {
        fcm.send(enabled ? 'enable' : 'disable', ts);
    } else {
        console.warn(`[server] Global OFF: skipping the broadcast push because `
            + `${live.length} override(s) are live (${live.join(', ')}). Devices `
            + `converge on the 30s poll; the server declines meanwhile.`);
    }
    res.json({ success: true, globalForwarding: enabled });
});

// Clear forward log on devices
/**
 * Who a one-shot command is aimed at.
 *
 * A user can only ever command their own phones — the target is their own id
 * and the body is ignored. An admin may say "all" (the default, which is
 * exactly today's behaviour) or name one user.
 */
/**
 * @returns {string|null|false} user id, null for everyone, false if invalid.
 *
 * FALSE IS NOT null. slug() returns '' for a name with no letters or digits, and
 * '' is falsy — so a malformed target fell straight through to the broadcast
 * branch. Aiming at garbage widened the scope to every device, which is the
 * opposite of what the caller asked for. Widening scope on bad input is never
 * the safe default.
 */
function commandTarget(req) {
    if (req.session.role !== 'admin') return req.session.userId;
    const t = (req.body || {}).target;
    if (t === undefined || t === null || t === '' || t === 'all') return null;
    // Users switched off: there are no users to target, and a user topic would
    // reach nobody while the dashboard said otherwise (review, 4.41.3).
    if (!store.usersEnabled()) return false;

    const id = store.users.slug(t);
    if (!id) return false;
    if (store.usersEnabled() && !store.users.listUsers().some(u => u.id === id)) return false;
    return id;
}

/** Shared guard: reject an invalid target rather than broadening it. */
function rejectBadTarget(target, res) {
    if (target !== false) return false;
    res.status(400).json({ error: 'Unknown target user. Use "all" or an existing user id.' });
    return true;
}

/** Broadcast topic, or one owner's. */
function topicFor(target) { return target ? 'user_' + target : undefined; }

app.post('/api/clear-log', requireToken, (req, res) => {
    const target = commandTarget(req);
    if (rejectBadTarget(target, res)) return;
    const ts = store.triggerClearLog(Date.now(), target);
    fcm.send('clear_log', ts, topicFor(target));
    res.json({ success: true, target: target || 'all' });
});

// Send test message to devices
app.post('/api/test', requireToken, (req, res) => {
    const target = commandTarget(req);
    if (rejectBadTarget(target, res)) return;
    const ts = store.triggerTestMessage(Date.now(), target);
    fcm.send('test', ts, topicFor(target));
    // Which phones it was aimed at, so the dashboard can show who answers
    // (4.41.3: Test also wakes a sleeping phone — app 4.37.0).
    const run = wake.start(ts, target, req.session);
    res.json({ success: true, target: target || 'all', run });
});

// Keep online (4.41.3, admin only): phones stay awake until turned off.
// { on: true, target } / { on: false }. The push is a signal — the phone asks
// /api/settings for the state, so a stale or late push cannot turn it on.
app.post('/api/keep-online', requireAdmin, (req, res) => {
    const on = (req.body || {}).on === true;
    let target = null;
    if (on) {
        target = commandTarget(req);
        if (rejectBadTarget(target, res)) return;
    }
    const r = keepOnline.set(on, target, req.session);
    for (const t of r.topicTargets) fcm.send('keep_online', r.status.ts, topicFor(t));
    res.json({ success: true, status: r.status });
});

app.get('/api/keep-online', requireAdmin, (req, res) => {
    res.json({ status: keepOnline.status() });
});

// The admin's recent push alerts (OTP Master, 4.42.0): what was sent, newest
// last — the in-app list for an admin who muted the notifications.
// Last 24 h, at most 50 (4.42.1); POST /api/alerts/clear empties it.
app.get('/api/alerts', requireAdmin, (req, res) => {
    res.json({ alerts: alerts.recent(), topics: alerts.TOPICS });
});

app.post('/api/alerts/clear', requireAdmin, (req, res) => {
    res.json({ ok: true, cleared: alerts.clearRecent() });
});

// The caller's newest Test: which phones answered (woke, or sent the test message).
app.get('/api/test/status', requireToken, (req, res) => {
    res.json({ run: wake.status(req.session) });
});

// Force the device to fetch and forward its newest SMS.
//
// Distinct from /api/test, which asks the device to invent a message. This asks
// it to go and find a real one it may never have seen — the case where the app
// was force-stopped when the SMS arrived, and nothing on this server can know
// the message ever existed.
app.post('/api/fetch-latest', requireToken, (req, res) => {
    const target = commandTarget(req);
    if (rejectBadTarget(target, res)) return;
    const ts = store.triggerFetchLatest(Date.now(), target);
    fcm.send('fetch_latest', ts, topicFor(target));
    res.json({ success: true, fetchLatestTs: ts, target: target || 'all' });
});

// ─── Per-user forwarding override ───────────────────────────────
//
// A user turning their OWN phones back on while the admin's global switch is
// off. Any signed-in user may do this for themselves — there is deliberately no
// per-user bar on it, by Riad's decision.
app.post('/api/override', usersGate, requireToken, (req, res) => {
    const { minutes, userId } = req.body || {};
    // An admin may start one on a user's behalf; a user only for themselves.
    const target = (req.session.role === 'admin' && userId)
        ? store.users.slug(userId) : req.session.userId;

    const r = store.startOverride(target, minutes);
    if (!r.ok) return res.status(400).json({ error: r.error });

    // A DISTINCT ACTION, not 'enable'.
    //
    // It reused 'enable', and the push handler treats enable/disable as "the
    // admin toggled the dashboard" — which clears local_opt_out. So starting
    // your own override switched your phone back on even if you had
    // deliberately switched it off AT the phone. 'override_on' says what it is:
    // forward now, but the global switch has NOT moved.
    fcm.send('override_on', Date.now(), 'user_' + target);
    res.json({ success: true, expiresAt: r.expiresAt, minutes: r.minutes,
               clamped: r.clamped, ceiling: store.overrideCeilingMinutes() });
});

app.post('/api/override/cancel', usersGate, requireToken, (req, res) => {
    const { userId } = req.body || {};
    const target = (req.session.role === 'admin' && userId)
        ? store.users.slug(userId) : req.session.userId;
    store.cancelOverride(target);
    if (!store.isForwardingEnabled()) fcm.send('override_off', Date.now(), 'user_' + target);
    res.json({ success: true });
});

app.get('/api/override', usersGate, requireToken, (req, res) => {
    res.json({
        ceiling:   store.overrideCeilingMinutes(),
        mine:      store.overrideRemaining(req.session.userId),
        all:       req.session.role === 'admin' ? store.listOverrides() : undefined
    });
});

// Clear all SMS from server
app.post('/api/clear-all', requireToken, (req, res) => {
    // A user clears only their own. Admin clears everything, as today.
    store.clearAll(req.session.role === 'admin' ? null : req.session.userId);
    res.json({ success: true });
});

// Update filters
app.post('/api/filters', requireAdmin, (req, res) => {
    const { filters } = req.body || {};
    if (!Array.isArray(filters)) return res.status(400).json({ error: 'filters must be an array' });

    // Refuse a rule that can never match. A double-escaped or group-less
    // pattern looks perfectly fine sitting in the dashboard and silently loses
    // every OTP from that sender — and because a sender rule does not fall back
    // to DEFAULT, one bad paste kills that sender outright. Fail here instead.
    const problems = [];
    for (const rule of filters) {
        const label = (rule && rule.phoneNumber) || '(unnamed)';
        // Patterns were validated exhaustively and the NAME never was — so a
        // rule with a blank name saved cleanly and then claimed every sender.
        const ruleProblem = otp.validateRule(rule);
        if (ruleProblem) { problems.push(`${label}: ${ruleProblem}`); continue; }
        const pats = (rule && rule.patterns) || [];
        if (!Array.isArray(pats) || pats.length === 0) {
            problems.push(`${label}: no patterns`);
            continue;
        }
        for (const p of pats) {
            const why = otp.validatePattern(p);
            if (why) problems.push(`${label}: ${why}  —  got ${JSON.stringify(p)}`);
        }
    }
    if (problems.length) {
        return res.status(400).json({ error: 'Some patterns would never match', problems });
    }

    store.setFilters(filters);
    teach.resolveUnread(store.getSettings().filters);
    teach.resolveSuggestions(store.getSettings().filters);
    // Taught examples these filters now read wrong. A WARNING, not a refusal:
    // removing a format on purpose must stay possible — but never silently.
    const warnings = teach.brokenExamples(store.getSettings().filters, store.getFilterExamples());
    res.json({ success: true, warnings });
});

// ═════════════════════════════════════════════════════════════════
//  Teach from SMS (4.43.0) — admin only. See lib/teach.js.
// ═════════════════════════════════════════════════════════════════

function teachAnalysis(body) {
    const b = body || {};
    // Until the SAVED filters are known, the running ones may be the env
    // catch-all — and Add writes the whole filter set back. Taught during a
    // cold start or a Firestore outage, that wiped the saved rules and examples
    // (review, 4.43.0). Refused instead, with the reason.
    if (!store.teachReady()) {
        return { ok: false, canApply: false, status: 503,
                 error: 'The saved filters have not loaded yet (server starting, or Firestore unreachable). '
                      + 'Teach is off until they have — try again in a moment. Settings → Config storage shows why.' };
    }
    return teach.analyze({
        message: b.message, otpPart: b.otpPart, rule: b.rule, sender: b.sender, recipient: b.recipient,
        filters: store.getSettings().filters,
        examples: store.getFilterExamples(),
        recent: store.recentMessages(200)
    });
}

/** The analysis as the client sees it: the full proposed filter set stays here. */
function publicAnalysis(a) {
    const out = Object.assign({}, a);
    delete out.proposedFilters;
    return out;
}

app.get('/api/teach', requireAdmin, (req, res) => {
    const filters = store.getSettings().filters;
    res.json({
        unread:      teach.listUnread(),
        suggestions: teach.listSuggestions(),
        examples:    store.getFilterExamples(),
        // Sender rules to choose from — DEFAULT is never taught.
        rules:    filters.filter(r => r && r.phoneNumber !== 'DEFAULT').map(r => String(r.phoneNumber)),
        broken:   teach.brokenExamples(filters, store.getFilterExamples())
    });
});

app.post('/api/teach/test', requireAdmin, (req, res) => {
    const a = teachAnalysis(req.body);
    res.status(a.ok ? 200 : (a.status || 400)).json(publicAnalysis(a));
});

app.post('/api/teach/apply', requireAdmin, (req, res) => {
    const body = req.body || {};
    // Add applies only what a Test showed: no basedOn, no Add.
    if (typeof body.basedOn !== 'string' || !body.basedOn) {
        return res.status(400).json({ error: 'Press Test first — Add applies exactly what Test showed.' });
    }
    const a = teachAnalysis(body);
    if (!a.ok) return res.status(a.status || 400).json(publicAnalysis(a));
    // Test showed one thing; apply must do exactly that or nothing. Another
    // admin's save (or a Teach) in between makes the preview stale.
    if (body.basedOn !== a.basedOn) {
        return res.status(409).json(Object.assign(publicAnalysis(a), {
            error: 'The filters changed after you pressed Test. Here is the result with the current filters — '
                 + 'check it and press Add again.' }));
    }
    if (!a.canApply) {
        return res.status(400).json(Object.assign(publicAnalysis(a), {
            error: 'Not added — it would break a message that reads correctly today', problems: a.blocked }));
    }
    // The same gate as a manual save: nothing reaches the running filters
    // without passing it.
    const problems = [];
    for (const rule of a.proposedFilters) {
        const why = otp.validateRule(rule);
        if (why) { problems.push(`${rule.phoneNumber}: ${why}`); continue; }
        for (const p of rule.patterns || []) {
            const w = otp.validatePattern(p);
            if (w) problems.push(`${rule.phoneNumber}: ${w}`);
        }
    }
    if (problems.length) return res.status(400).json({ error: 'Some patterns would never match', problems });

    const message = String(body.message).replace(/\r\n/g, '\n');
    const examples = teach.addExample(store.getFilterExamples(),
        { rule: a.rule, sender: a.sender, recipient: a.recipient, message, code: a.code, at: Date.now() });
    store.setFilters(a.proposedFilters, examples);
    const resolved = teach.resolveUnread(store.getSettings().filters);
    teach.resolveSuggestions(store.getSettings().filters);
    store.broadcast('teach_change', { at: Date.now() }, { adminOnly: true });
    // The SMS that is waiting right now (if it is still in its OTP window) was
    // re-read by setFilters — say so, because that is the OTP someone needs.
    const waiting = store.recentMessages(200).reverse().find(m => m.message === String(body.message) && m.code);
    console.log(`[teach] ${a.rule}: added ${JSON.stringify(a.pattern)} — code ${a.code}`);
    res.json({ success: true, rule: a.rule, code: a.code, pattern: a.pattern, resolvedUnread: resolved,
               waitingNowReads: waiting ? waiting.code : null });
});

app.post('/api/teach/example/delete', requireAdmin, (req, res) => {
    const { rule, at } = req.body || {};
    if (typeof rule !== 'string' || !rule.trim()) return res.status(400).json({ error: 'rule required' });
    const r = teach.removeExample(store.getFilterExamples(), rule, at);
    if (!r.removed) return res.status(404).json({ error: 'No such example — it may have been deleted already' });
    store.setFilterExamples(r.examples);
    store.broadcast('teach_change', { at: Date.now() }, { adminOnly: true });
    res.json({ success: true });
});

app.post('/api/teach/unread/dismiss', requireAdmin, (req, res) => {
    const { ref } = req.body || {};
    if (typeof ref !== 'string') return res.status(400).json({ error: 'ref required' });
    const ok = teach.dismissUnread(ref);
    // Every open admin tab drops it too (they reload on teach_change).
    if (ok) store.broadcast('teach_change', { at: Date.now() }, { adminOnly: true });
    res.json({ success: ok });
});

// ═════════════════════════════════════════════════════════════════
//  Auto-teach suggestions (4.44.0)
//
// Apply: re-runs analyze() to verify the suggestion is still valid against
// the CURRENT filters, then applies exactly like manual Teach — same gate,
// same checks, same example saved. The operator clicked one button; the
// safety is the same as Teach.
// ═════════════════════════════════════════════════════════════════
app.post('/api/teach/suggestions/apply', requireAdmin, (req, res) => {
    const { ref } = req.body || {};
    if (typeof ref !== 'string') return res.status(400).json({ error: 'ref required' });

    // Find the suggestion.
    const all = teach.listSuggestions();
    const s = all.find(x => x.ref === ref);
    if (!s) return res.status(404).json({ error: 'Suggestion not found — it may have expired or been dismissed.' });

    // The filters may have changed since the suggestion was queued.
    // Re-run analyze() with the CURRENT state, exactly like Teach Apply does.
    if (!store.teachReady()) {
        return res.status(503).json({ error: 'The saved filters have not loaded yet — try again in a moment.' });
    }
    const a = teach.analyze({
        message:   s.message,
        otpPart:   s.code,
        rule:      s.rule,
        sender:    s.sender,
        recipient: s.recipient,
        filters:   store.getSettings().filters,
        examples:  store.getFilterExamples()
    });
    if (!a.ok) return res.status(400).json({ error: a.error });
    if (!a.canApply) {
        return res.status(400).json({ error: 'Cannot apply — it would break a message that reads correctly today.',
                                      problems: a.blocked });
    }

    // Same validation gate as manual Teach and manual save.
    const problems = [];
    for (const rule of a.proposedFilters) {
        const why = otp.validateRule(rule);
        if (why) { problems.push(`${rule.phoneNumber}: ${why}`); continue; }
        for (const p of rule.patterns || []) {
            const w = otp.validatePattern(p);
            if (w) problems.push(`${rule.phoneNumber}: ${w}`);
        }
    }
    if (problems.length) return res.status(400).json({ error: 'Some patterns would never match', problems });

    // Apply: save the pattern and the taught example.
    const examples = teach.addExample(store.getFilterExamples(),
        { rule: a.rule, sender: a.sender, recipient: a.recipient,
          message: s.message, code: a.code, at: Date.now() });
    store.setFilters(a.proposedFilters, examples);
    teach.resolveUnread(store.getSettings().filters);
    teach.resolveSuggestions(store.getSettings().filters);
    teach.dismissSuggestion(ref);
    store.broadcast('teach_change', { at: Date.now() }, { adminOnly: true });
    console.log(`[teach] Suggestion applied for "${a.rule}": ${JSON.stringify(a.pattern)}`);

    const waiting = store.recentMessages(200).reverse()
        .find(m => m.message === s.message && m.code);
    res.json({ success: true, rule: a.rule, code: a.code, pattern: a.pattern,
               waitingNowReads: waiting ? waiting.code : null });
});

app.post('/api/teach/suggestions/dismiss', requireAdmin, (req, res) => {
    const { ref } = req.body || {};
    if (typeof ref !== 'string') return res.status(400).json({ error: 'ref required' });
    const ok = teach.dismissSuggestion(ref);
    if (ok) store.broadcast('teach_change', { at: Date.now() }, { adminOnly: true });
    res.json({ success: ok });
});

// Update auto-delete minutes
app.post('/api/auto-delete', requireAdmin, (req, res) => {
    const { minutes } = req.body || {};
    if (typeof minutes !== 'number') return res.status(400).json({ error: 'minutes must be a number' });
    store.setAutoDeleteMinutes(minutes);
    res.json({ success: true });
});

// ═════════════════════════════════════════════════════════════════
// IDENTITY — users, devices, allowed hosts (admin only)
// ═════════════════════════════════════════════════════════════════
//
// Every route here is behind USERS_ENABLED and requireAdmin. With the flag off
// they answer 404, so the surface does not exist until you turn it on.

function usersGate(req, res, next) {
    if (!store.usersEnabled()) return res.status(404).json({ error: 'Users are not enabled' });
    next();
}

/**
 * Refuse a change that could not be saved.
 *
 * While the identity load has never succeeded, markDirty() correctly refuses to
 * persist — so creating a user "worked", appeared on screen, and vanished at the
 * next restart. Silently. Accepting an edit you cannot keep is worse than
 * refusing it, because the operator walks away believing it is done.
 */
/**
 * @returns {boolean} true if the request was already answered and must stop.
 *
 * One check, two audiences. The admin can act on "press Retry now"; someone
 * enrolling with a code cannot — they are not looking at Settings and have no
 * way to reach it. Telling them to would send them hunting for a screen they
 * will never find, so they get the one instruction that is true for them.
 */
function identityNotLoaded(res, message) {
    if (store.users.isLoaded()) return false;
    res.status(503).json({ error: message });
    return true;
}

// DECLARATIONS, not const middleware. Routes are registered in file order and
// /api/set-password sits several hundred lines ABOVE this block; a const here
// would be in its temporal dead zone at registration time and the server would
// refuse to start. usersGate above is a declaration for the same reason.
function requireIdentityLoaded(req, res, next) {
    if (identityNotLoaded(res,
        'User data has not loaded from Firestore yet, so changes cannot be '
      + 'saved and would be lost at the next restart. Your existing accounts '
      + 'are safe in Firestore. Open Settings > Config storage and press '
      + 'Retry now, or wait — it retries by itself.')) return;
    next();
}

/**
 * The same guard, worded for the person enrolling.
 *
 * =============================================================================
 * /api/set-password WAS THE ONE IDENTITY WRITE WITH NO GUARD.
 *
 * Every other mutating identity route has had this since it was added; this one
 * was missed, and it is the route a NEW user hits. During a Firestore outage it
 * accepted the password, cleared the one-time enrollment code in memory, and
 * then markDirty() correctly refused to persist any of it — so the account came
 * back after the next restart with no password and the OLD code live again,
 * while the person had been told they were enrolled and could not sign in.
 *
 * Refusing up front is the whole point of the guard: an edit you cannot keep
 * must not be accepted, and this is the edit that costs someone their account.
 * =============================================================================
 */
function requireIdentityLoadedForEnroll(req, res, next) {
    if (identityNotLoaded(res,
        'The server cannot save your password right now because it is still loading '
      + 'its user data. Nothing has been changed and your enrollment code still '
      + 'works — wait a moment and try again, or tell the admin if it keeps '
      + 'happening.')) return;
    next();
}

app.get('/api/users', usersGate, requireAdmin, (req, res) => {
    res.json({ users: store.users.listUsers(), stats: store.users.stats() });
});

// Create a user. The enrollment code is returned ONCE, here. Hand it over out
// of band; it is what stops a passwordless account being claimed by whoever
// learns the username.
app.post('/api/users', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const { name } = req.body || {};
    const r = store.users.createUser(name);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ success: true, user: r.user, enrollCode: r.enrollCode });
});

// Reissue a code. The existing password stops working immediately — this is
// both the reset path and the "they forgot it" path.
app.post('/api/users/:id/reissue', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const r = store.users.reissueCode(req.params.id);
    if (!r.ok) return res.status(404).json({ error: r.error });
    store.revokeSessionsFor(store.users.slug(req.params.id));
    res.json({ success: true, enrollCode: r.enrollCode });
});

// Deactivate / reactivate.
//
// Deactivating revokes every live session on the spot, so their controls stop
// responding mid-click rather than at token expiry, AND their phones stop
// forwarding — store.forwardingFor() declines every push from a device whose
// owner is inactive. (This comment said the devices kept forwarding to admin,
// which was reversed in server 4.27.0. Purge is the step that frees devices.)
app.post('/api/users/:id/active', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const { active } = req.body || {};
    if (typeof active !== 'boolean') return res.status(400).json({ error: 'active must be boolean' });
    const r = store.users.setActive(req.params.id, active);
    if (!r.ok) return res.status(404).json({ error: r.error });
    const killed = active ? 0 : store.revokeSessionsFor(store.users.slug(req.params.id));
    // Deactivation ends an override immediately (store.js says so) — it used
    // to linger, counted as live by the global OFF, and came back on
    // reactivation (audit, 4.42.1).
    if (!active) store.cancelOverride(store.users.slug(req.params.id));
    outbox.sweep();          // a deactivated user's queued SMS must not go out
    res.json({ success: true, user: r.user, sessionsRevoked: killed });
});

// Purge. Deliberately separate from deactivate and deliberately second: a hard
// delete on a live system takes phones off their owner instantly and has no
// undo. History is NOT rewritten — a message records what happened when it
// happened, and keeps the userId it was stamped with.
app.post('/api/users/:id/purge', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const id = store.users.slug(req.params.id);
    const r = store.users.purgeUser(id);
    if (!r.ok) return res.status(404).json({ error: r.error });
    store.revokeSessionsFor(id);
    store.cancelOverride(id);   // a new user of the same name must not inherit it
    outbox.sweep();
    res.json({ success: true, unassignedDevices: r.unassignedDevices });
});

// ─── Devices ────────────────────────────────────────────────────

// ─── Move phones to a new server ────────────────────────────────
//
// The app has understood `set_url` since 4.28.0 and nothing could send it, so
// the feature existed only in the phone. This is the other half.
//
// THE ALLOWLIST IS CHECKED HERE TOO, not only on the phone. The app would refuse
// a host that is not on the list — correctly — but the operator would see a
// cheerful "sent" and no phones moving, with no way to tell that from FCM being
// broken. Refusing here means the mistake is reported where it was made.
app.post('/api/set-url', usersGate, requireAdmin, (req, res) => {
    const { url, target } = req.body || {};
    const raw = String(url || '').trim();
    if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(raw)) {
        return res.status(400).json({ error: 'Enter a full https:// URL' });
    }
    const host = raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
    const allowed = store.users.getAllowedHosts();
    // 4.42.0: REQUIRED, not "if configured". The check below sends this
    // server's API key and admin password to the new host; a typo must never
    // send them to a stranger's address — only to a host you listed.
    if (!allowed.includes(host)) {
        return res.status(400).json({
            error: `"${host}" is not on the allowed hosts list, so every phone would `
                 + `refuse it. Add it under Allowed server hosts first.`
        });
    }

    // Same rule as the one-shot commands: a malformed target must not become
    // "every phone", which here would move the entire fleet to a new server.
    let who = null;
    if (target !== undefined && target !== null && target !== '' && target !== 'all') {
        who = store.users.slug(target);
        if (!who || !store.users.listUsers().some(u => u.id === who)) {
            return res.status(400).json({ error: 'Unknown target user. Omit it, or use "all".' });
        }
    }
    // 4.42.0: check the new server FIRST (reachable, same API key), then keep
    // the move pending here so every phone gets it on its next poll too — see
    // lib/move.js. Async: the check can take a while on a sleeping instance.
    // One at a time: a slow check finishing after a newer move must not undo it.
    if (moveInFlight) return res.status(409).json({ error: 'Another move is being checked — wait for it to finish.' });
    moveInFlight = true;
    const gen = ++moveGeneration;
    (async () => {
        const pre = await move.preflight(raw, process.env.API_KEY, process.env.DASHBOARD_PASSWORD,
                                         undefined, undefined, SERVER_ID);
        if (!pre.ok) return res.status(400).json({ error: pre.error });
        // Stop pressed while the new server was being checked (up to ~45 s):
        // that answer said "cancelled" — the move must not then go out to every
        // phone anyway (review, 4.43.1).
        if (gen !== moveGeneration) {
            return res.status(409).json({ error: 'Cancelled while the new server was being checked — no phone was moved.' });
        }
        const ts = Date.now();
        move.set(raw, ts, who, (req.session && req.session.userId) || 'admin');
        fcm.send('set_url', ts, who ? 'user_' + who : undefined, { url: raw });
        store.broadcast('settings_change', { key: 'serverMove', value: move.status() }, { adminOnly: true });
        console.warn(`[server] set_url pushed: ${raw} -> ${who || 'all devices'} (pending on the poll too)`);
        res.json({
            success: true, url: raw, target: who || 'all', move: move.status(), warnings: pre.warnings,
            note: 'Moving. Phones move now by push, and any that miss it move on their next '
                + 'check-in with this server (app 4.38.0+). Keep this server running until they have.'
                + (pre.warnings.length ? ' ' + pre.warnings.join(' ') : '')
        });
    })().catch(e => { console.error('[server] set-url:', e); if (!res.headersSent) res.status(500).json({ error: 'Move failed: ' + e.message }); })
        .finally(() => { moveInFlight = false; });
});
let moveInFlight = false;
/** Bumped by a cancel: a check still running when it is pressed must not move anyone. */
let moveGeneration = 0;

// Stop a pending move: phones not yet moved stay here. Phones that moved stay
// moved — push this server's address from the new one to bring them back.
app.post('/api/set-url/cancel', usersGate, requireAdmin, (req, res) => {
    const checking = moveInFlight;
    moveGeneration++;                        // a check in flight now ends without moving anyone
    const was = move.clear();
    store.broadcast('settings_change', { key: 'serverMove', value: null }, { adminOnly: true });
    res.json({ success: true, cancelled: !!was || checking });
});

// Force a re-read of config and identity from Firestore.
//
// The boot read retries on its own, but when a load has been failing you want to
// be able to say "try now" and watch, rather than wait out a backoff and wonder.
app.post('/api/reload', requireAdmin, asyncRoute(async (req, res) => {
    // Awaited: the flush inside must complete before we answer, or the dashboard
    // refreshes against a state the reload has not finished producing.
    await store.reloadDurable();
    res.json({ success: true });
}));

app.get('/api/devices', usersGate, requireAdmin, (req, res) => {
    res.json({ devices: store.users.listDevices().map(d => Object.assign(d, {
                   // The Clear Log this device SHOULD have done: the newer of the
                   // broadcast one and its owner's targeted one. Compared with
                   // d.clearedTs on the dashboard to show cleared / pending.
                   clearTarget: store.commandsFor(d.id).clearLogTs || 0
               })),
               // Removed devices are NOT listed (4.39.0, Riad's rule). Since
               // 4.45.0 the admin sees the ways back: removed phones asking to
               // come back, and removed phones that were reinstalled.
               requests: store.users.listRequests(),
               returned: store.users.listReturned(),
               hideAfterDays: store.users.HIDE_AFTER_DAYS,
               deleteAfterDays: store.users.DELETE_AFTER_DAYS });
});

app.post('/api/devices/:id/assign', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const { userId } = req.body || {};
    const r = store.users.assignDevice(req.params.id, userId === null ? null : userId);
    if (!r.ok) return res.status(400).json({ error: r.error });
    outbox.sweep();          // a reassigned phone does not send its old owner's queue
    res.json({ success: true, device: r.device });
});

app.post('/api/devices/:id/rename', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const r = store.users.renameDevice(req.params.id, (req.body || {}).name);
    if (!r.ok) return res.status(404).json({ error: r.error });
    res.json({ success: true, device: r.device });
});

// Push a username to one phone, and make that user its owner (server 4.38.0).
// See users.pushUsername for the two effects and why the push is confirmed by
// the phone rather than assumed.
app.post('/api/devices/:id/push-username', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const id = String(req.params.id || '');
    if (store.users.isRevoked(id)) {
        // 4.45.1: this said "only when the app is reinstalled" — stale since
        // 4.45.0, when a removed phone can ask to come back with a username.
        return res.status(409).json({ error: 'This device was removed. It comes back only '
            + 'through you: its user saves a username on the phone (you then Approve the '
            + 'request under Devices → Removed phones), or the app is reinstalled (you can '
            + 'then Reactivate it).' });
    }
    const r = store.users.pushUsername(id, (req.body || {}).userId);
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    // Its own topic, so exactly this phone hears it. The poll carries the same
    // value for a phone FCM cannot reach; the app de-duplicates by ts.
    fcm.send('set_username', r.ts, 'device_' + id, { username: r.name });
    res.json({ success: true, username: r.name, ts: r.ts, device: r.device });
});

// The number this phone's SIM actually is.
//
// THE ONE CONTROL THAT MAKES AN UNRESOLVED SIM FETCHABLE. A carrier that never
// writes EF_MSISDN leaves the phone unable to read its own number, so the store
// files the message under a per-device key — visible on the dashboard and
// unreachable to GET /get?number=..., which looks precisely like the SMS never
// arriving. The number is not anywhere in the system to be found; it is in the
// operator's head. This is where it goes.
//
// Leave it blank on a dual-SIM phone where NEITHER SIM resolves: filing under
// one of the two would route the other's OTP to the wrong number, and refusing
// to guess is the right answer. See users.setDeviceSim.
app.post('/api/devices/:id/sim', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const r = store.users.setDeviceSim(req.params.id, (req.body || {}).simNumber);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ success: true, device: r.device });
});

app.post('/api/devices/:id/remove', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const r = store.users.removeDevice(req.params.id);
    if (!r.ok) return res.status(404).json({ error: 'No such device' });
    outbox.sweep();
    res.json({ success: true });
});

// ─── Ways back for a removed phone (4.45.0) ──────────────────────
//
// Approve / Deny a removed phone's request (it entered a username without
// reinstalling), and Reactivate / Dismiss a removed phone that was reinstalled.
// See "WAYS BACK" in lib/users.js. Admin only, identity must be loaded (a
// decision made against a cache could not be saved).
app.post('/api/devices/:id/approve', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const id = String(req.params.id || '');
    const r = store.users.approveRequest(id);
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    // Wake it: the phone polls at once, sees revoked:false and unlocks. Without
    // FCM it finds out on its next 30 s poll.
    fcm.send('sync', Date.now(), 'device_' + id, {});
    store.notifyDevicesChanged();
    outbox.sweep();
    res.json({ success: true, device: r.device, userId: r.userId });
});

app.post('/api/devices/:id/deny', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const id = String(req.params.id || '');
    const r = store.users.denyRequest(id);
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    fcm.send('sync', Date.now(), 'device_' + id, {});   // the phone learns at once and forgets the username
    store.notifyDevicesChanged();
    res.json({ success: true });
});

app.post('/api/devices/:id/reactivate', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const id = String(req.params.id || '');
    const r = store.users.reactivateReturned(id);
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    let pushed = null;
    if (r.userId) {
        // Owner the same way Push username does it: assigned now, and the name
        // written into the phone's Settings (confirmed when it registers).
        const p = store.users.pushUsername(id, r.userId);
        if (p.ok) { fcm.send('set_username', p.ts, 'device_' + id, { username: p.name }); pushed = p.name; }
    }
    store.notifyDevicesChanged();
    outbox.sweep();
    res.json({ success: true, device: store.users.getDevice(id),
               owner: pushed, ownerMissing: !!r.ownerMissing });
});

app.post('/api/devices/:id/dismiss-returned', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const r = store.users.dismissReturned(String(req.params.id || ''));
    if (r.ok) store.notifyDevicesChanged();
    res.json({ success: r.ok });
});

// ─── Allowed hosts ──────────────────────────────────────────────
//
// Served to the app on /api/settings so moving to a new server is a dashboard
// edit rather than a reinstall. The app keeps its COMPILED-IN host as a
// permanent anchor that no remote list can remove, so a bad list here can never
// strand a phone.
app.get('/api/allowed-hosts', usersGate, requireAdmin, (req, res) => {
    res.json({ hosts: store.users.getAllowedHosts() });
});

app.post('/api/allowed-hosts', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const r = store.users.setAllowedHosts((req.body || {}).hosts);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ success: true, hosts: r.hosts });
});

// ─── Device registration (from the app, API key auth) ───────────
//
// A phone announcing itself. It is NOT rejected for having no owner: its
// messages file to admin and it appears on the dashboard as unassigned, waiting
// for a click. Rejecting it would mean a new phone silently forwards nothing,
// which is the worst possible failure for a system whose job is not to lose
// messages.
app.post('/api/register', requireApiKey, (req, res) => {
    if (!store.usersEnabled()) {
        // Older-app compatibility runs the other way too: with the flag off,
        // say so plainly rather than 404ing an app that will retry forever.
        return res.json({ success: true, usersEnabled: false });
    }
    const { deviceId, model, name, claimedUser, installId, sims, canSendSms, appVersion, requestRef } = req.body || {};
    // SIM 1 / SIM 2 as the phone has them (app 4.35.0). Passed through ONLY
    // when it is a list: an older app sends nothing, and "nothing" must keep
    // what is stored rather than read as "both slots empty".
    const simsBefore = store.users.simsVersion();
    const device = store.users.registerDevice(deviceId, {
        model, name, claimedUser, installId,
        requestRef: typeof requestRef === 'string' ? requestRef : undefined,
        sims: Array.isArray(sims) ? sims : undefined,
        // Can this phone send for the dashboard (app 4.36.0)? Absent = keep.
        canSendSms: typeof canSendSms === 'boolean' ? canSendSms : undefined,
        appVersion: typeof appVersion === 'string' ? appVersion : undefined
    });
    // An open Users & Devices panel shows the change without a reload.
    if (store.users.simsVersion() !== simsBefore) store.notifyDevicesChanged();

    // REMOVED, and not reactivated by this attempt. 200 rather than 403 on
    // purpose: the app reads 401/403 from this server as "the API key is
    // wrong", and reporting a revocation that way would send the operator
    // rebuilding the APK over a button somebody pressed on the dashboard. The
    // flag says what happened; the status code stays out of it. Same reasoning
    // as the 200 on a declined /sms.
    if (device && device.revoked) {
        // `request` (4.45.0): where a username this removed phone sent stands —
        // pending (waiting for the admin), denied, unknown_user, inactive_user,
        // or '' when it sent none. `requestRef` names the ask, so a restart
        // re-sending the same username is not mistaken for a new one.
        return res.json({ success: false, usersEnabled: true,
                          revoked: true, needsUsername: false, error: device.error,
                          request: device.request || '', requestRef: device.requestRef || '' });
    }
    if (device && device.error) return res.status(400).json({ error: device.error });
    res.json({
        success: true, usersEnabled: true,
        deviceId: device.id,
        assigned: !!device.userId,
        // The EFFECTIVE owner after precedence, not the raw assignment — this
        // is what the phone joins an FCM topic for.
        userId:   store.users.ownerOf(device.id) === store.users.ADMIN_ID
                      ? '' : store.users.ownerOf(device.id),
        claimStatus: store.users.claimStatus(device.id),
        // Same rule as /api/settings: OMITTED when there is no list. An explicit
        // [] here wiped the list a phone already had (an empty list means "any
        // host") on every app start — including the request that woke a cold
        // server before its identity had even loaded (audit, 4.42.1).
        ...(store.users.getAllowedHosts().length
              ? { allowedHosts: store.users.getAllowedHosts() } : {})
    });
});

// ═════════════════════════════════════════════════════════════════
// SEND SMS FROM THE DASHBOARD (server 4.41.0) — see lib/outbox.js
// ═════════════════════════════════════════════════════════════════
//
// Dashboard side: any signed-in caller, scoped by role inside the outbox (a user
// sends only from their own phones, and only when the admin has switched it on).
// Phone side: the API key, plus the device id the job was queued for.

// What the composer may offer this caller.
app.get('/api/send/options', usersGate, requireToken, (req, res) => {
    res.json(outbox.options(req.session));
});

app.post('/api/send', usersGate, requireToken, (req, res) => {
    // Only the public fields: retryOf / expectFromNumber are set by /retry alone.
    const { fromDeviceId, fromSlot, to, message } = req.body || {};
    const r = outbox.createBatch(req.session, { fromDeviceId, fromSlot, to, message });
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error, problems: r.problems, skipped: r.skipped });
    res.json({ success: true, batchId: r.batchId, jobs: r.jobs, skipped: r.skipped });
});

// Retry one failed SMS as a NEW job (4.41.2): same SIM, recipient and text,
// every send check applied again, at most once per job. See outbox.retry.
app.post('/api/send/retry', usersGate, requireToken, (req, res) => {
    const { jobId } = req.body || {};
    if (!jobId) return res.status(400).json({ error: 'Give jobId' });
    const r = outbox.retry(req.session, String(jobId));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error, skipped: r.skipped });
    res.json({ success: true, batchId: r.batchId, jobs: r.jobs });
});

app.get('/api/send/jobs', usersGate, requireToken, (req, res) => {
    res.json({ jobs: outbox.list(req.session, req.query.limit),
               quota: outbox.options(req.session).quota });
});

app.post('/api/send/cancel', usersGate, requireToken, (req, res) => {
    const { jobId, batchId } = req.body || {};
    if (!jobId && !batchId) return res.status(400).json({ error: 'Give jobId or batchId' });
    const n = outbox.cancel(req.session,
        { jobId: jobId ? String(jobId) : null, batchId: batchId ? String(batchId) : null });
    if (n < 0) {
        return res.status(503).json({ error: 'The send queue is still loading after a restart — try again in a few seconds.' });
    }
    res.json({ success: true, cancelled: n });
});

// Delete finished SMS from the outbox (4.41.3): one, several, or all you may
// clear. Text and number are erased at once; see outbox.clear.
app.post('/api/send/clear', usersGate, requireToken, (req, res) => {
    const { jobIds, all } = req.body || {};
    const r = outbox.clear(req.session, { jobIds: Array.isArray(jobIds) ? jobIds : undefined, all: all === true });
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json({ success: true, cleared: r.cleared });
});

// Admin: who may send, and how many per day.
app.post('/api/users/:id/send', usersGate, requireAdmin, requireIdentityLoaded, (req, res) => {
    const { enabled, dailyLimit } = req.body || {};
    const r = store.users.setSendPermission(req.params.id, { enabled, dailyLimit });
    if (!r.ok) return res.status(400).json({ error: r.error });
    // Switched off: their queued SMS expire NOW, not when a phone next asks.
    outbox.sweep();
    res.json({ success: true, user: r.user });
});

// The phone takes its next jobs. A removed device gets nothing.
app.get('/api/send/pull', usersGate, requireApiKey, (req, res) => {
    const deviceId = String(req.query.deviceId || '');
    if (!/^[a-f0-9]{16}$/i.test(deviceId)) return res.status(400).json({ error: 'deviceId required' });
    store.users.noteInstall(deviceId, req.query.installId);
    if (store.users.isRevoked(deviceId)) return res.json({ jobs: [], revoked: true });
    store.users.touchDevice(deviceId);
    res.json({ jobs: outbox.pull(deviceId) });
});

// The phone reports what happened to a job.
app.post('/api/send/report', usersGate, requireApiKey, (req, res) => {
    const b = req.body || {};
    const r = outbox.report(String(b.deviceId || ''), b);
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json({ success: true, status: r.job.status });
});

// ═════════════════════════════════════════════════════════════════
// HISTORY (admin only)
// ═════════════════════════════════════════════════════════════════
//
// Admin only, by decision. The archive holds full SMS text.

function historyGate(req, res, next) {
    if (!history.enabled()) {
        return res.status(404).json({ error: 'History is not enabled' });
    }
    next();
}

app.get('/api/history', historyGate, requireAdmin, asyncRoute(async (req, res) => {
    const rows = await firestore.queryHistory(history.COLLECTION, {
        userId: req.query.userId || null,
        from:   req.query.from   || null,
        to:     req.query.to     || null,
        limit:  req.query.limit  || 200
    });
    res.json({ messages: rows, stats: history.stats() });
}));

/**
 * Daily counts by outcome, for the activity strip.
 *
 * Computed from the same rows rather than a separate aggregate collection: at
 * 5-10 users the volume does not justify one, and an aggregate that can drift
 * out of step with the data it summarises is a bug waiting to happen.
 */
app.get('/api/history/summary', historyGate, requireAdmin, asyncRoute(async (req, res) => {
    const days = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 30));
    const from = Date.now() - days * 86400_000;
    // Firestore caps what one query returns, so this is a sample, not a census
    // — and it was being presented as totals. Say so rather than quietly
    // understating a busy month.
    const LIMIT = 500;
    // Optional user scope (4.44.3) — the dashboard's user picker. Same index as
    // GET /api/history?userId= (userId ==, receivedAt desc), so no new one.
    const userId = typeof req.query.userId === 'string' && req.query.userId ? req.query.userId : null;
    const rows = await firestore.queryHistory(history.COLLECTION, { userId, from, limit: LIMIT });

    const byDay = {};
    for (const r of rows) {
        // Dhaka day (UTC+6, no DST) — the operator's day, as everywhere else;
        // a 03:00 SMS was counted under the previous date (review, 4.43.1).
        const day = new Date(Number(r.receivedAt) + 6 * 3600_000).toISOString().slice(0, 10);
        if (!byDay[day]) byDay[day] = { day, total: 0, fetched: 0, expired: 0, superseded: 0, no_code: 0, cleared: 0 };
        byDay[day].total++;
        if (byDay[day][r.outcome] !== undefined) byDay[day][r.outcome]++;
    }
    const totals = rows.reduce((a, r) => {
        a.total++; if (a[r.outcome] !== undefined) a[r.outcome]++; return a;
    }, { total: 0, fetched: 0, expired: 0, superseded: 0, no_code: 0, cleared: 0 });
    // Of the codes that were extracted and then FINISHED ON THEIR OWN, how many
    // were fetched. no_code (nothing to fetch) and cleared (an operator removed
    // it) are not fetch failures, so they are not in the denominator — they
    // were, and a run of promotional SMS read as a falling fetch rate.
    const fetchable = totals.fetched + totals.expired + totals.superseded;

    res.json({
        days: Object.values(byDay).sort((a, b) => a.day.localeCompare(b.day)),
        totals,
        truncated: rows.length >= LIMIT,
        limit: LIMIT,
        // The one number that is this system's health: of the codes it managed
        // to extract, how many were actually used.
        fetchRate: fetchable ? Math.round((totals.fetched / fetchable) * 100) : null
    });
}));

app.post('/api/history/delete', historyGate, requireAdmin, asyncRoute(async (req, res) => {
    const { ids, olderThanDays } = req.body || {};
    if (Array.isArray(ids) && ids.length) {
        const n = await firestore.deleteHistory(history.COLLECTION, ids.map(String));
        return res.json({ success: true, deleted: n });
    }
    if (olderThanDays !== undefined) {
        const days = parseInt(olderThanDays, 10);
        if (!(days >= 0)) return res.status(400).json({ error: 'olderThanDays must be a number' });
        const n = await firestore.deleteHistoryBefore(history.COLLECTION,
            Date.now() - days * 86400_000);
        return res.json({ success: true, deleted: n });
    }
    res.status(400).json({ error: 'Give ids or olderThanDays' });
}));

// Full settings (for dashboard settings panel)
// Scoped by role. This returned identity.userList — every user id and name —
// and every user's override, to ANY signed-in caller, while /api/users was
// admin-only. An inconsistent boundary is a boundary with a hole in it.
app.get('/api/full-settings', requireToken, (req, res) => {
    const isAdmin = req.session.role === 'admin';
    // fcm included so "is push actually reaching my phones?" is answerable.
    // send() is fire-and-forget by design, so without this a broken service
    // account is completely silent — the dashboard toggle still returns 200 and
    // the device just never hears about it.
    // config included so "which source are these filters from, and did my last
    // save actually reach the cloud?" is answerable without reading the logs.
    const settings = store.getSettings();
    if (!isAdmin) { delete settings.filters; }
    res.json(Object.assign(settings, {
        fcm:     isAdmin ? fcm.getStatus() : null,
        config:  isAdmin ? store.configStatus() : null,
        history: isAdmin ? history.stats() : null,
        outbox:  isAdmin ? outbox.stats() : null,
        // A "Push to all phones" still being delivered (4.42.0), or null.
        serverMove: isAdmin ? move.status() : null,
        identity: !store.usersEnabled() ? null : (isAdmin
            ? Object.assign(store.users.stats(), { overrides: store.listOverrides(),
                                                   overrideCeiling: store.overrideCeilingMinutes() })
            // A user needs exactly two things from here: how long an override may
            // run, and whether THEIRS is running. Not the roster.
            : { overrideCeiling: store.overrideCeilingMinutes(),
                overrides: store.overrideRemaining(req.session.userId) > 0
                    ? { [req.session.userId]: { remainingMs: store.overrideRemaining(req.session.userId) } }
                    : {} }),
        me: { userId: req.session.userId, role: req.session.role }
    }));
});


// ═════════════════════════════════════════════════════════════════
// STATIC (dashboard) — mounted LAST
// ═════════════════════════════════════════════════════════════════
//
// Below the API routes on purpose. express.static does a filesystem stat on
// every request that reaches it, so mounting it first made every /get and /sms
// pay for a lookup of a file that was never going to exist. Nothing above
// handles '/', so the dashboard still serves from here exactly as before.
// ABOVE the static handler, despite what the note above says about mounting
// static last. A file called public/health would otherwise shadow the keepalive
// endpoint — harmless today, and a genuinely confusing outage the day someone
// adds one. /health is one comparison; the ordering argument was about the
// filesystem stat that /sms and /get would pay for, and this route is neither.
app.get('/health', (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() | 0 });
});

app.use(express.static(path.join(__dirname, 'public')));


// ═════════════════════════════════════════════════════════════════
// 404 AND ERRORS — always JSON, never an HTML page
// ═════════════════════════════════════════════════════════════════
//
// A mistyped endpoint used to return Express's HTML error page. The
// fetching userscript does JSON.parse on the reply, so it threw, and
// the catch treated it exactly like "OTP not ready" — retrying for a
// minute against an endpoint that does not exist, with nothing said.
// JSON here means a client always gets an answer it can read.
app.use((req, res) => {
    res.status(404).json({
        success: false, otp: '',
        error: `No such endpoint: ${req.method} ${req.path}`
    });
});

// Four arguments — this is Express's error handler. asyncRoute funnels
// every async failure here instead of into an unhandled rejection.
app.use((err, req, res, next) => {
    // Honour a status the error already carries. express.json() rejects a
    // malformed body with status 400 — reporting that as 500 would tell the
    // client the SERVER is broken when the request was, and send it retrying
    // against a fault it can actually fix.
    const status = (err && (err.status || err.statusCode)) || 500;

    if (status >= 500) {
        console.error(`[server] ${req.method} ${req.path} failed:`, err && err.stack || err);
    }
    if (res.headersSent) return;

    res.status(status).json({
        success: false, otp: '',
        // A client error names itself; a server error never leaks its internals.
        error: status < 500 ? (err.message || 'Bad request') : 'Internal error'
    });
});


// ═════════════════════════════════════════════════════════════════
// HEALTH
// ═════════════════════════════════════════════════════════════════


// ─── Last-resort guards ─────────────────────────────────────────
//
// Staying up is worth more than a clean exit here. A crash loses every OTP in
// memory and costs a cold start; a logged error costs a line in the log. The
// error handler above catches everything routed through Express — these two
// cover a timer, an SSE write or a background task that Express never sees.
process.on('unhandledRejection', (reason) => {
    console.error('[server] Unhandled rejection (kept running):', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[server] Uncaught exception (kept running):', err && err.stack || err);
});


// ─── Start server ───────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
    console.log(`[server] GetOTP Render v${require('./package.json').version} on port ${PORT}`);
    console.log(`[server] POST /sms           — receive SMS`);
    console.log(`[server] GET  /get           — OTP fetch (add &wait=20 to long-poll)`);
    console.log(`[server] GET  /api/settings  — app polling`);
    console.log(`[server] GET  /api/stream    — SSE dashboard`);
    console.log(`[server] GET  /              — dashboard`);
    console.log(`[server] GET  /health        — keepalive`);
});


// ─── Graceful shutdown ──────────────────────────────────────────
//
// =============================================================================
// A REDEPLOY USED TO DROP WHATEVER WAS STILL WAITING TO BE SAVED.
//
// Render stops the old instance with SIGTERM on every deploy, and nothing here
// listened for it. Config and identity writes are debounced by two seconds and
// the archive flushes every thirty — so a filter saved, or a user created, just
// before a deploy existed only in memory when the process died. A deploy is the
// exact event Firestore was brought in to survive.
//
// On SIGTERM/SIGINT: stop accepting connections, push every pending Firestore
// write and the archive queue, then exit. Bounded, because Render kills the
// process anyway after its grace period, and a hung network must not turn a
// clean stop into a forced one. Parked long-polls and SSE streams are not
// waited for: their clients reconnect to the new instance on their own.
// =============================================================================
const SHUTDOWN_DEADLINE_MS = 10_000;
// `var`, not `let`: POST /sms reads it, and is declared far above this line.
var shuttingDown = false;

async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} — saving pending writes before exit`);
    const hardStop = setTimeout(() => {
        console.error('[server] Shutdown deadline reached — exiting with writes outstanding');
        process.exit(0);
    }, SHUTDOWN_DEADLINE_MS);
    hardStop.unref();

    try { server.close(); } catch (e) { /* already closed */ }
    // Held phone checks: answer now, so the phones reconnect to the next instance.
    try { settingsHold.releaseAll(); } catch (e) { /* best effort */ }
    // The outbox starts NOW, alongside the config and identity saves — it used
    // to wait behind up to 8 s of them and 2 s of alerts inside the 10 s
    // deadline, so a slow Firestore at a deploy reached it last (review, 4.43.1).
    const outboxEarly = outbox.flush().catch(() => { /* logged inside */ });
    // LOOP, not once. flushNow awaits a write already in flight; a newer save
    // queued behind it is re-armed on a 0 ms timer that would otherwise fire
    // after process.exit. Repeat until nothing is pending or the deadline nears.
    const writesDeadline = Date.now() + SHUTDOWN_DEADLINE_MS - 2000;
    do {
        try { await firestore.flushNow(); } catch (e) { /* logged inside */ }
        const st = firestore.getStatus();
        if (!st.pendingWrite) break;
        // A write that FAILED will not succeed by being hammered for the next
        // eight seconds; it is logged, and the state file still holds it.
        if (st.lastWriteOk === false || st.identityWriteOk === false) break;
        await new Promise(r => setTimeout(r, 50));
    } while (Date.now() < writesDeadline);
    // SMS-failure alerts waiting in their 30 s batch: their jobs are already
    // marked alerted (and saved so below), so a batch lost here is lost for
    // good. Send it first, bounded (review, 4.42.0).
    try {
        await Promise.race([alerts.flushSms(), new Promise(r => setTimeout(r, 2000))]);
    } catch (e) { /* fcm.send logs */ }
    // The outbox queue: a job created just before a deploy must survive it.
    await outboxEarly;
    try { await outbox.flush(); } catch (e) { /* logged inside */ }
    try {
        const n = await history.drain(Date.now() + SHUTDOWN_DEADLINE_MS - 1000);
        if (n) console.log(`[server] Archived ${n} message(s) on the way out`);
    } catch (e) { /* logged inside */ }
    // Once more, last: anything a request already in progress changed while
    // the archive drained (new changes are refused above with 503).
    try { await outbox.flush(); } catch (e) { /* logged inside */ }
    try { await firestore.flushNow(); } catch (e) { /* logged inside */ }
    console.log('[server] Pending writes saved — exiting');
    process.exit(0);
}

process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT',  () => { shutdown('SIGINT'); });
