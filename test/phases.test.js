/**
 * test/phases.test.js — per-user override, admin targeting, and the archive.
 *
 * The three things worth pinning here:
 *
 *   1. THE OVERRIDE IS ENFORCED SERVER-SIDE. A device that never hears about
 *      the window still cannot deliver outside it, and the answer /sms enforces
 *      is the same one /api/settings hands the app — those two disagreeing is
 *      what produced the old "off switch that undoes itself".
 *
 *   2. TARGETING NEEDED NO APP CHANGE. The one-shot timestamps are served per
 *      device as max(broadcast, owner's), and RemoteCommands already
 *      de-duplicates by timestamp. A targeted command must not cancel a
 *      broadcast one, or vice versa.
 *
 *   3. THE ARCHIVE NEVER RUNS WHILE A MESSAGE IS ALIVE, and the outcome is
 *      recorded correctly — that field is the whole point of the feature.
 *
 * Run: node test/phases.test.js
 */

const assert = require('assert');
const http   = require('http');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

process.env.DASHBOARD_PASSWORD   = 'admin-pw';
process.env.API_KEY              = 'test-key';
process.env.USERS_ENABLED        = 'true';
process.env.HISTORY_ENABLED      = 'true';
process.env.FIRESTORE_ENABLED    = 'true';
process.env.FIREBASE_SERVICE_ACCOUNT = '{"stub":true}';
process.env.OVERRIDE_MAX_MINUTES = '30';
process.env.OTP_PATTERNS         = '(\\d{4,8})';
process.env.AUTO_DELETE_MINUTES  = '1';
process.env.STATE_FILE           = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'getotp-ph-')), 'state.json');
process.env.PORT                 = '3991';

// Stub Firestore BEFORE the server initialises it, so nothing touches a network.
const firestore = require('../lib/firestore');
const archived = [];
firestore.init = function () {
    // A stub shaped like the parts of the client this server actually uses:
    // batched writes, a chainable query, and single-document get/set. Anything
    // it does not implement would throw rather than silently pass, which is the
    // point — a stub that swallows unknown calls proves nothing.
    const query = () => {
        const q = {
            where: () => q,
            orderBy: () => q,
            limit: () => q,
            get: async () => ({
                empty: archived.length === 0,
                size: archived.length,
                forEach: (fn) => archived.forEach(r => fn({ data: () => r, ref: {} }))
            })
        };
        return q;
    };
    // Documents PERSIST in this Map. A stub whose set() writes to nothing cannot
    // catch a read-after-write bug — and the reload race below is exactly that.
    const store = new Map();
    firestore._setDbForTests({
        batch: () => ({ set: (ref, v) => archived.push(v), delete: () => {}, commit: async () => {} }),
        collection: (c) => Object.assign(query(), {
            doc: (id) => ({
                get: async () => {
                    const d = store.get(c + '/' + id);
                    return { exists: !!d, data: () => d };
                },
                set: async (v) => { store.set(c + '/' + id, v); }
            })
        })
    });
};

const history = require('../lib/history');
const store   = require('../lib/store');
require('../server.js');

const BASE = 'http://127.0.0.1:3991';

function req(method, urlPath, { body, token, apiKey } = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = {};
        if (data) { headers['Content-Type'] = 'application/json';
                    headers['Content-Length'] = Buffer.byteLength(data); }
        if (token)  headers['Authorization'] = 'Bearer ' + token;
        if (apiKey) headers['X-Api-Key'] = apiKey;
        const r = http.request(BASE + urlPath, { method, headers }, res => {
            let raw = '';
            res.on('data', c => raw += c);
            res.on('end', () => {
                let parsed = null;
                try { parsed = JSON.parse(raw); } catch (e) {}
                resolve({ status: res.statusCode, body: parsed, raw });
            });
        });
        r.on('error', reject);
        if (data) r.write(data);
        r.end();
    });
}

(async () => {
    await new Promise(r => setTimeout(r, 300));

    const admin = (await req('POST', '/api/login', { body: { password: 'admin-pw' } })).body.token;

    // Two users, one device each.
    const rc = (await req('POST', '/api/users', { token: admin, body: { name: 'Rahim' } })).body.enrollCode;
    const kc = (await req('POST', '/api/users', { token: admin, body: { name: 'Karim' } })).body.enrollCode;
    await req('POST', '/api/set-password', { body: { username: 'rahim', code: rc, password: 'rahim-password' } });
    await req('POST', '/api/set-password', { body: { username: 'karim', code: kc, password: 'karim-password' } });
    const rahim = (await req('POST', '/api/login', { body: { username: 'rahim', password: 'rahim-password' } })).body.token;

    const devR = (await req('POST', '/api/register', { apiKey: 'test-key', body: { model: 'Galaxy A14' } })).body.deviceId;
    const devK = (await req('POST', '/api/register', { apiKey: 'test-key', body: { model: 'Redmi 12' } })).body.deviceId;
    await req('POST', `/api/devices/${devR}/assign`, { token: admin, body: { userId: 'rahim' } });
    await req('POST', `/api/devices/${devK}/assign`, { token: admin, body: { userId: 'karim' } });

    // ─────────────────────────────────────────────────────────────────────────
    // 1. PER-USER OVERRIDE
    // ─────────────────────────────────────────────────────────────────────────
    await req('POST', '/api/toggle', { token: admin, body: { enabled: false } });

    let res = await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'IVAC', recipient: '01711111111', message: 'Your OTP is 111111', deviceId: devR } });
    assert.strictEqual(res.body.ignored, true, 'global OFF declines every device');

    // Rahim turns his own phones back on.
    res = await req('POST', '/api/override', { token: rahim, body: {} });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.minutes, 30, 'defaults to the admin ceiling');

    res = await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'IVAC', recipient: '01711111111', message: 'Your OTP is 222222', deviceId: devR } });
    assert.ok(!res.body.ignored, "rahim's phone forwards again");

    res = await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'IVAC', recipient: '01733333333', message: 'Your OTP is 333333', deviceId: devK } });
    assert.strictEqual(res.body.ignored, true,
        "karim's phone must be UNAFFECTED — an override is per user, not a back door "
        + 'to the global switch');

    // The instruction the app is given must match the enforcement.
    const rSettings = (await req('GET', '/api/settings?deviceId=' + devR, { apiKey: 'test-key' })).body;
    const kSettings = (await req('GET', '/api/settings?deviceId=' + devK, { apiKey: 'test-key' })).body;
    assert.strictEqual(rSettings.globalForwarding, true,
        'the app is TOLD to forward — enforcement and instruction must not disagree');
    assert.strictEqual(kSettings.globalForwarding, false, "and karim's is told not to");

    // The ceiling is a clamp, not a refusal.
    res = await req('POST', '/api/override', { token: rahim, body: { minutes: 600 } });
    assert.strictEqual(res.body.minutes, 30, 'an over-long request is clamped');
    assert.strictEqual(res.body.clamped, true, 'and says so');

    // Re-enabling globally does NOT cancel it — it runs out its own clock.
    await req('POST', '/api/toggle', { token: admin, body: { enabled: true } });
    assert.ok(store.overrideRemaining('rahim') > 0,
        'an active override survives the admin re-enabling global forwarding — '
        + 'Riad\'s decision: a thing you turned on for 30 minutes stays on for 30 minutes');

    // Deactivation is a deliberate revocation and ends it now.
    await req('POST', '/api/toggle', { token: admin, body: { enabled: false } });
    await req('POST', '/api/users/rahim/active', { token: admin, body: { active: false } });
    res = await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'IVAC', recipient: '01711111111', message: 'Your OTP is 444444', deviceId: devR } });
    assert.strictEqual(res.body.ignored, true,
        'a deactivated owner cannot keep forwarding through an override');
    await req('POST', '/api/users/rahim/active', { token: admin, body: { active: true } });
    await req('POST', '/api/toggle', { token: admin, body: { enabled: true } });

    // Admin has the global switch and does not get a personal override.
    res = await req('POST', '/api/override', { token: admin, body: {} });
    assert.strictEqual(res.status, 400, 'admin uses the global switch — two switches drift apart');

    // ─────────────────────────────────────────────────────────────────────────
    // 2. TARGETING — no app change was needed for this
    // ─────────────────────────────────────────────────────────────────────────
    const before = (await req('GET', '/api/settings?deviceId=' + devK, { apiKey: 'test-key' })).body;

    await req('POST', '/api/test', { token: admin, body: { target: 'rahim' } });
    const rAfter = (await req('GET', '/api/settings?deviceId=' + devR, { apiKey: 'test-key' })).body;
    const kAfter = (await req('GET', '/api/settings?deviceId=' + devK, { apiKey: 'test-key' })).body;

    assert.ok(rAfter.testMessageTs > 0, "the targeted user's device sees the command");
    assert.strictEqual(kAfter.testMessageTs, before.testMessageTs,
        'a device belonging to someone else must not see it');

    // A broadcast afterwards must still reach the targeted user.
    await new Promise(r => setTimeout(r, 5));
    await req('POST', '/api/test', { token: admin, body: { target: 'all' } });
    const rBroadcast = (await req('GET', '/api/settings?deviceId=' + devR, { apiKey: 'test-key' })).body;
    assert.ok(rBroadcast.testMessageTs > rAfter.testMessageTs,
        'a later broadcast must still reach a user who was targeted before it — '
        + 'the two layers are independent, which is why this is max() not a replacement');

    // A user can only ever command their own phones.
    await new Promise(r => setTimeout(r, 5));
    const kBefore2 = (await req('GET', '/api/settings?deviceId=' + devK, { apiKey: 'test-key' })).body;
    await req('POST', '/api/test', { token: rahim, body: { target: 'karim' } });
    const kAfter2 = (await req('GET', '/api/settings?deviceId=' + devK, { apiKey: 'test-key' })).body;
    assert.strictEqual(kAfter2.testMessageTs, kBefore2.testMessageTs,
        "a user naming someone else's id must not reach their phones — the target is "
        + 'taken from the SESSION, never from the body');

    // ─────────────────────────────────────────────────────────────────────────
    // 3. ARCHIVE — deferred, and the outcome is right
    // ─────────────────────────────────────────────────────────────────────────
    archived.length = 0;
    const qBefore = history.stats().queued;

    await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'bKash', recipient: '01755555555', message: 'Your OTP is 555555', deviceId: devR } });
    assert.strictEqual(history.stats().queued, qBefore,
        'ARRIVAL MUST QUEUE NOTHING. The archive only sees finished messages, which is '
        + 'what removes it from the live path entirely');
    assert.strictEqual(archived.length, 0, 'and certainly must not write');

    // Fetched.
    assert.strictEqual(store.getOtp('01755555555'), '555555');
    assert.strictEqual(history.stats().queued, qBefore + 1, 'a fetch finishes it');

    // Superseded.
    await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'bKash', recipient: '01766666666', message: 'Your OTP is 666666', deviceId: devR } });
    await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: 'bKash', recipient: '01766666666', message: 'Your OTP is 777777', deviceId: devR } });

    await history.flush();
    const outcomes = archived.reduce((a, r) => { a[r.outcome] = (a[r.outcome] || 0) + 1; return a; }, {});
    assert.ok(outcomes.fetched >= 1, 'a consumed code is archived as fetched: '
        + JSON.stringify(outcomes));
    assert.ok(outcomes.superseded >= 1, 'a replaced one as superseded');

    const fetched = archived.find(r => r.outcome === 'fetched');
    assert.strictEqual(fetched.userId, 'rahim', 'the owner is recorded');
    assert.strictEqual(fetched.code, '555555', 'and the extracted code');
    assert.ok(fetched.deviceLabel && fetched.deviceLabel.includes('Galaxy'),
        'and a label a human can read, not a hex id: ' + fetched.deviceLabel);
    assert.ok(fetched.expireAt instanceof Date,
        'with a TTL field so the collection cannot grow without bound');

    // History is admin-only.
    //
    // Fresh token: deactivating rahim earlier revoked his sessions, which is the
    // behaviour we want — but it means the old token now answers 401, and a 401
    // would not prove anything about ROLE.
    const rahim2 = (await req('POST', '/api/login',
        { body: { username: 'rahim', password: 'rahim-password' } })).body.token;
    assert.ok(rahim2, 'rahim can sign in again after reactivation');

    res = await req('GET', '/api/history', { token: rahim2 });
    assert.strictEqual(res.status, 403, 'the archive holds full SMS text — admin only');
    res = await req('GET', '/api/history/summary', { token: admin });
    assert.strictEqual(res.status, 200, 'admin can read it');

    // ─────────────────────────────────────────────────────────────────────────
    // The dashboard must be ABLE to aim. Server-side targeting is useless if the
    // control offers nothing to aim at — which is exactly what shipped: the
    // dropdown read `identity.userList` and nothing ever sent it, so an admin
    // saw "All users" and no other option.
    // ─────────────────────────────────────────────────────────────────────────
    res = await req('GET', '/api/full-settings', { token: admin });
    const list = (res.body.identity || {}).userList;
    assert.ok(Array.isArray(list), 'the dashboard needs a user list to build the target menu');
    assert.ok(list.some(u => u.id === 'rahim' && u.name === 'Rahim'),
        'with ids to send and names to display: ' + JSON.stringify(list));
    // 4.44.3: per-user phone counts for the "Phones online" tile when scoped.
    for (const u of list) {
        assert.ok(Number.isInteger(u.devices) && Number.isInteger(u.online) && u.online <= u.devices,
            'each user carries devices/online counts: ' + JSON.stringify(u));
    }
    assert.ok(list.reduce((a, u) => a + u.devices, 0) <= res.body.identity.devices,
        'per-user counts never exceed the total');

    await req('POST', '/api/users/karim/active', { token: admin, body: { active: false } });
    res = await req('GET', '/api/full-settings', { token: admin });
    assert.ok(!(res.body.identity.userList || []).some(u => u.id === 'karim'),
        'a deactivated user is not offered as a target — their phones file to admin anyway');
    await req('POST', '/api/users/karim/active', { token: admin, body: { active: true } });

    // ─────────────────────────────────────────────────────────────────────────
    // GLOBAL SETTINGS ARE ADMIN ONLY — enforced, not merely hidden.
    // A user could previously change the OTP filters and the global forwarding
    // switch: one person breaking extraction for everybody.
    // ─────────────────────────────────────────────────────────────────────────
    for (const [p, body] of [['/api/filters', { filters: [] }],
                             ['/api/auto-delete', { minutes: 5 }],
                             ['/api/toggle', { enabled: false }]]) {
        res = await req('POST', p, { token: rahim2, body });
        assert.strictEqual(res.status, 403, p + ' must be admin only');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Test messages are never archived — they would depress the fetch rate,
    // which is the one number meant to say the system is healthy.
    // ─────────────────────────────────────────────────────────────────────────
    archived.length = 0;
    const qBase = history.stats().queued;
    await req('POST', '/sms', { apiKey: 'test-key', body: {
        sender: history.TEST_SENDER, recipient: '01777777777',
        message: 'Test OTP: 123456 (SIM 1)', deviceId: devR } });
    assert.strictEqual(store.getOtp('01777777777'), '123456', 'a test message still works');
    assert.strictEqual(history.stats().queued, qBase,
        'but is NOT queued for the archive — it is something the system invented');

    // ─────────────────────────────────────────────────────────────────────────
    // Deleting individual archived messages by id.
    // ─────────────────────────────────────────────────────────────────────────
    res = await req('POST', '/api/history/delete',
        { token: admin, body: { ids: ['some-archived-id'] } });   // archived[] was cleared above
    assert.strictEqual(res.status, 200, 'admin can delete selected messages by id');
    assert.strictEqual(typeof res.body.deleted, 'number', 'and is told how many went');

    res = await req('POST', '/api/history/delete', { token: admin, body: {} });
    assert.strictEqual(res.status, 400,
        'a delete with neither ids nor an age is refused rather than guessed at');

    res = await req('POST', '/api/history/delete',
        { token: rahim2, body: { ids: ['anything'] } });
    assert.strictEqual(res.status, 403, 'and it stays admin-only');

    // ─────────────────────────────────────────────────────────────────────────
    // A stray click must not discard an open panel.
    // ─────────────────────────────────────────────────────────────────────────
    const fs2 = require('fs');
    const html = fs2.readFileSync(__dirname + '/../public/index.html', 'utf8');
    assert.ok(!/if\(event\.target===this\)/.test(html),
        'click-to-dismiss threw away half-typed filter patterns for a mis-aimed click, '
        + 'and there is no undo for that');
    assert.ok(/class="hist-cb"/.test(html), 'history rows carry a selection checkbox');
    assert.ok(!/onclick="[^"]*\$\{esc\(/.test(html),
        'and the row id travels as a data attribute, never inside an inline handler');

    // ─────────────────────────────────────────────────────────────────────────
    // #1 THE SSE STREAM MUST BE SCOPED.
    //
    // /api/messages was scoped and the live stream was not, so a user saw their
    // own messages on load and then everybody's — full text and codes. The
    // scoping added in Phase 4 was defeated by the thing that makes the
    // dashboard live.
    // ─────────────────────────────────────────────────────────────────────────
    {
        const rahimTok = (await req('POST', '/api/login',
            { body: { username: 'rahim', password: 'rahim-password' } })).body.token;

        // The stream now takes a single-use ticket, not the session token —
        // EventSource cannot set headers and a URL ends up in proxy logs.
        const ticket = (await req('GET', '/api/stream-ticket',
            { token: rahimTok })).body.ticket;
        assert.ok(ticket, 'a signed-in caller can obtain a stream ticket');

        const seen = [];
        const streamReq = require('http').get(
            BASE + '/api/stream?ticket=' + ticket, (r) => {
                r.on('data', c => seen.push(String(c)));
            });
        await new Promise(r => setTimeout(r, 300));

        // A message belonging to KARIM's device.
        await req('POST', '/sms', { apiKey: 'test-key', body: {
            sender: 'IVAC', recipient: '01798989898', message: 'Your OTP is 989898',
            deviceId: devK } });
        // ...and one belonging to RAHIM's.
        await req('POST', '/sms', { apiKey: 'test-key', body: {
            sender: 'IVAC', recipient: '01797979797', message: 'Your OTP is 979797',
            deviceId: devR } });
        await new Promise(r => setTimeout(r, 400));
        streamReq.destroy();

        const stream = seen.join('');
        assert.ok(stream.includes('979797'),
            "a user must still receive their OWN messages live");
        // A ticket is single use: replaying it must fail.
        const replay = await new Promise(resolve => {
            require('http').get(BASE + '/api/stream?ticket=' + ticket,
                r => resolve(r.statusCode)).on('error', () => resolve(0));
        });
        assert.strictEqual(replay, 401, 'a stream ticket dies on use');

        assert.ok(!stream.includes('989898'),
            "AND MUST NOT RECEIVE ANOTHER USER'S. The stream carried full text and "
            + 'codes to every logged-in client.');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // A RELOAD MUST NOT OVERTAKE THE WRITE IT IS ABOUT TO OVERWRITE.
    //
    // Found by probing the endpoints in order: after POST /api/reload, every
    // request from a user's session answered 401 — because the account it
    // belonged to had been erased from memory. Writes are debounced 2s, so
    // re-reading inside that window returns the document as it was BEFORE the
    // user was created, and users.load() replaces memory with it.
    //
    // And loadedOk stays true through a reload, so the next ordinary change
    // would have written that emptier state back as fact.
    // ─────────────────────────────────────────────────────────────────────────
    {
        await req('POST', '/api/users', { token: admin, body: { name: 'Fragile' } });
        assert.ok(store.users.listUsers().some(u => u.id === 'fragile'),
            'the user exists in memory immediately');

        // Immediately — inside the debounce window.
        res = await req('POST', '/api/reload', { token: admin });
        assert.strictEqual(res.status, 200);
        await new Promise(r => setTimeout(r, 300));

        assert.ok(store.users.listUsers().some(u => u.id === 'fragile'),
            'AND SURVIVES A RELOAD ISSUED INSIDE THE WRITE DEBOUNCE. The reload must '
            + 'flush pending writes before it re-reads, or it re-reads a document that '
            + 'predates the change and erases it.');
    }

    console.log('ok — override is per user and server-enforced, targeting needed no app '
        + 'change, and the archive only ever sees finished messages');
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
