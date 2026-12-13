/**
 * test/settings-hold.test.js — the held phone check (server 4.45.2, app 4.40.2).
 *
 * Riad: a phone must follow the dashboard switch instantly, also in the
 * background, on every brand. The phone keeps one check open on
 * /api/settings?wait=25&v=<what it has>; the server answers it the moment
 * anything for THAT phone changes, or after the wait.
 *
 *   1. A plain check is unchanged, plus `v` and `hold` (capability).
 *   2. A check with the CURRENT v is held; a dashboard toggle answers it at once
 *      with the new state.
 *   3. A held check with nothing changing is answered after its wait, same v.
 *   4. A stale v is answered at once (the phone missed a change).
 *   5. Per phone: a change for phone B does not answer phone A's check.
 *   6. Commands (Test), username pushes and removals answer it too.
 *   7. A change with no HTTP request behind it is caught by the 1 s tick.
 *   8. At most two held per phone — a third is answered at once with hold:0,
 *      which is what keeps a misbehaving client out of a tight loop.
 *   9. A phone that hangs up frees its slot.
 *  10. Presence is reported when the check ARRIVES (touchDevice once).
 *
 * Run: node test/settings-hold.test.js
 */

const assert = require('assert');
const http   = require('http');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'getotp-hold-'));
Object.assign(process.env, {
    STATE_FILE: path.join(DIR, 'state.json'), USERS_ENABLED: 'true', FIRESTORE_ENABLED: 'false',
    FORWARDING_DEFAULT: 'on', DASHBOARD_PASSWORD: 'admin-pw', API_KEY: 'k', PORT: '3986'
});
delete process.env.GATEWAYS;

const fcm = require('../lib/fcm');
fcm.send = async () => {};

const realLog = console.log;
console.log = () => {};
require('../server.js');
const store = require('../lib/store');

function req(method, p, { body, token, apiKey, onReq } = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = {};
        if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
        if (token)  headers.Authorization = 'Bearer ' + token;
        if (apiKey) headers['X-Api-Key'] = apiKey;
        const started = Date.now();
        const r = http.request({ host: '127.0.0.1', port: 3986, method, path: p, headers, agent: false }, res => {
            let raw = ''; res.on('data', c => raw += c);
            res.on('end', () => { let b = null; try { b = JSON.parse(raw); } catch (e) { /* */ }
                                  resolve({ status: res.statusCode, body: b, ms: Date.now() - started }); });
        });
        r.on('error', reject);
        if (onReq) onReq(r);
        if (data) r.write(data);
        r.end();
    });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const A = 'aaaaaaaaaaaaaaaa', B = 'bbbbbbbbbbbbbbbb';
const check = (id, q = '') => req('GET', `/api/settings?deviceId=${id}&installId=1111111111111111${q}`, { apiKey: 'k' });

(async () => {
    const token = (await req('POST', '/api/login', { body: { password: 'admin-pw' } })).body.token;
    await req('POST', '/api/users', { token, body: { name: 'rahim' } });
    await req('POST', '/api/register', { apiKey: 'k', body: { deviceId: A, installId: '1111111111111111', model: 'A' } });
    await req('POST', '/api/register', { apiKey: 'k', body: { deviceId: B, installId: '2222222222222222', model: 'B' } });

    // 1. plain check
    const p = await check(A);
    assert.strictEqual(p.status, 200);
    assert.strictEqual(p.body.globalForwarding, true);
    assert.ok(/^[a-f0-9]{16}$/.test(p.body.v), 'v present');
    assert.strictEqual(p.body.hold, 25, 'hold = capability');
    assert.ok(p.ms < 1000, 'plain check answered at once');
    assert.strictEqual((await check(A)).body.v, p.body.v, 'same state, same v (serverTime excluded)');
    realLog('ok 1 — plain check unchanged, carries v and hold');

    // 2. held, then a dashboard toggle answers it at once
    let v = p.body.v;
    const held = check(A, `&wait=10&v=${v}`);
    await sleep(300);
    const t0 = Date.now();
    await req('POST', '/api/toggle', { token, body: { enabled: false } });
    const h = await held;
    const lag = Date.now() - t0;
    assert.strictEqual(h.body.globalForwarding, false, 'answered with the NEW state');
    assert.notStrictEqual(h.body.v, v);
    assert.strictEqual(h.body.hold, 10);
    assert.ok(lag < 300, 'toggle reached the held check in ' + lag + ' ms');
    realLog(`ok 2 — dashboard OFF reached the held check in ${lag} ms`);
    v = h.body.v;
    const held2 = check(A, `&wait=10&v=${v}`);
    await sleep(200);
    const t1 = Date.now();
    await req('POST', '/api/toggle', { token, body: { enabled: true } });
    const h2 = await held2;
    assert.strictEqual(h2.body.globalForwarding, true);
    realLog(`ok 2b — dashboard ON reached it in ${Date.now() - t1} ms`);
    v = h2.body.v;

    // 3. nothing changes → answered after the wait, same v
    const quiet = await check(A, `&wait=2&v=${v}`);
    assert.ok(quiet.ms >= 1900 && quiet.ms < 3500, 'held for its wait: ' + quiet.ms);
    assert.strictEqual(quiet.body.v, v);
    assert.strictEqual(quiet.body.hold, 2);
    realLog('ok 3 — unchanged state answered after the wait');

    // 4. stale v → at once
    const stale = await check(A, '&wait=10&v=0000000000000000');
    assert.ok(stale.ms < 1000);
    assert.strictEqual(stale.body.v, v);
    realLog('ok 4 — a stale v is answered at once');

    // 5. per phone: B's change does not answer A
    const vB = (await check(B)).body.v;
    const heldA = check(A, `&wait=3&v=${v}`);
    const heldB = check(B, `&wait=10&v=${vB}`);
    await sleep(200);
    await req('POST', `/api/devices/${B}/push-username`, { token, body: { userId: 'rahim' } });
    const rB = await heldB;
    assert.ok(rB.body.pushUsername && rB.body.pushUsername.name === 'rahim', 'B got its push at once');
    assert.ok(rB.ms < 1000);
    const rA = await heldA;
    assert.ok(rA.ms >= 2800, 'A kept waiting: ' + rA.ms);
    assert.strictEqual(rA.body.v, v);
    realLog('ok 5 — a change for one phone answers only that phone');

    // 6. a Test command, and a removal
    const heldT = check(A, `&wait=10&v=${v}`);
    await sleep(200);
    await req('POST', '/api/test', { token, body: {} });
    const rT = await heldT;
    assert.ok(rT.ms < 1200 && rT.body.testMessageTs > 0, 'Test reached the held check');
    v = rT.body.v;
    const vB2 = (await check(B)).body.v;
    const heldR = check(B, `&wait=10&v=${vB2}`);
    await sleep(200);
    await req('POST', `/api/devices/${B}/remove`, { token, body: {} });
    const rR = await heldR;
    assert.strictEqual(rR.body.revoked, true);
    assert.strictEqual(rR.body.globalForwarding, false);
    assert.ok(rR.ms < 1200);
    realLog('ok 6 — Test and Remove reach the held check at once');

    // 7. no HTTP request behind the change → the tick
    const heldK = check(A, `&wait=10&v=${v}`);
    await sleep(200);
    store.setGlobalForwarding(false);
    const rK = await heldK;
    assert.strictEqual(rK.body.globalForwarding, false);
    assert.ok(rK.ms < 1800, 'tick caught it: ' + rK.ms);
    store.setGlobalForwarding(true);
    v = (await check(A)).body.v;
    realLog('ok 7 — a change with no request behind it is caught by the 1 s tick');

    // 8. two held per phone; a third answered at once with hold:0
    const c1 = check(A, `&wait=3&v=${v}`);
    const c2 = check(A, `&wait=3&v=${v}`);
    await sleep(200);
    const c3 = await check(A, `&wait=3&v=${v}`);
    assert.ok(c3.ms < 1000, 'third not held');
    assert.strictEqual(c3.body.hold, 0, 'hold:0 tells the phone to wait its 30 s');
    await Promise.all([c1, c2]);
    realLog('ok 8 — at most two held per phone; a refusal says hold:0');

    // 9. a phone that hangs up frees its slot
    let creq;
    await new Promise(resolve => {
        const r = http.request({ host: '127.0.0.1', port: 3986, method: 'GET', agent: false,
            path: `/api/settings?deviceId=${A}&installId=1111111111111111&wait=10&v=${v}`,
            headers: { 'X-Api-Key': 'k' } }, () => {});
        r.on('error', () => {});
        r.end();
        creq = r;
        setTimeout(resolve, 300);
    });
    creq.destroy();
    await sleep(300);
    const after = await check(A, `&wait=1&v=${v}`);
    assert.strictEqual(after.body.hold, 1, 'slot was freed (held, not refused)');
    realLog('ok 9 — a hung-up check frees its slot');

    // 10. presence on arrival
    const before = store.users.getDevice(A).lastSeen;
    await sleep(20);
    const q = check(A, `&wait=2&v=${v}`);
    await sleep(150);
    assert.ok(store.users.getDevice(A).lastSeen > before, 'lastSeen updated when the check arrived');
    await q;
    realLog('ok 10 — presence is reported when the check arrives');

    realLog('settings-hold: all passed');
    process.exit(0);
})().catch(e => { realLog('FAIL', e && e.stack || e); process.exit(1); });
