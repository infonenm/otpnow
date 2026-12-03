/**
 * test/device-return.test.js — the ways back for a removed phone (server 4.45.0).
 *
 * Riad's rule, revised: a removed phone never comes back BY ITSELF, but the
 * admin can take it back.
 *
 *   A. REQUEST: the removed phone (same install) sends a username → a request
 *      the admin sees (Devices + push). It stays removed — no forwarding —
 *      until Approve, which restores the row as it was (name, SIMs, fallback
 *      SIM) owned by the typed user. Deny: stays removed; a restart re-sending
 *      the same ask is told "denied" (and does not re-create it); typing a
 *      username again is a new ask. Unknown / deactivated users make no request.
 *   B. RETURNED: a reinstall lifts the removal as before (NEW, unassigned row),
 *      and the admin is told; Reactivate restores the old name, owner and
 *      fallback SIM. Dismiss drops the notice only.
 *
 * Plus: everything survives a reload, the poll carries the request state, and
 * the dashboard wires every action.
 *
 * Run: node test/device-return.test.js
 */

const assert = require('assert');
const http   = require('http');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'getotp-return-'));
Object.assign(process.env, {
    STATE_FILE: path.join(DIR, 'state.json'), USERS_ENABLED: 'true', FIRESTORE_ENABLED: 'false',
    FORWARDING_DEFAULT: 'on', DASHBOARD_PASSWORD: 'admin-pw', API_KEY: 'k', PORT: '3997'
});
delete process.env.GATEWAYS;

const fcm = require('../lib/fcm');
const pushes = [];
fcm.send = async (action, ts, topic, data) => { pushes.push({ action, topic, data: data || {} }); };

const realLog = console.log;
console.log = () => {};
require('../server.js');
const store  = require('../lib/store');
const users  = require('../lib/users');
const alerts = require('../lib/alerts');

function req(method, p, { body, token, apiKey } = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = {};
        if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
        if (token)  headers.Authorization = 'Bearer ' + token;
        if (apiKey) headers['X-Api-Key'] = apiKey;
        const r = http.request({ host: '127.0.0.1', port: 3997, method, path: p, headers }, res => {
            let raw = ''; res.on('data', c => raw += c);
            res.on('end', () => { let b = null; try { b = JSON.parse(raw); } catch (e) { /* */ }
                                  resolve({ status: res.statusCode, body: b }); });
        });
        r.on('error', reject);
        if (data) r.write(data);
        r.end();
    });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reg = (id, inst, extra) => req('POST', '/api/register', { apiKey: 'k',
    body: Object.assign({ deviceId: id, installId: inst, model: 'Galaxy A14' }, extra || {}) });
const poll = (id, inst) => req('GET', `/api/settings?deviceId=${id}&installId=${inst}`, { apiKey: 'k' });

const A_ID = 'aaaaaaaaaaaaaaaa', A_INST = '1111111111111111';
const B_ID = 'bbbbbbbbbbbbbbbb', B_INST = '2222222222222222', B_INST2 = '3333333333333333';
const SIMS = [{ slot: 1, number: '01711111111', source: 'manual' }, { slot: 2, number: '01822222222', source: 'manual' }];

(async () => {
    // ── the dashboard wires every action ──
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    for (const needle of ["'/approve'", "'/deny'", "'/reactivate'", "'/dismiss-returned'",
                          "addEventListener('device_request'", 'id="deviceReturnBox"']) {
        assert.ok(html.includes(needle), 'dashboard must contain ' + needle);
    }

    // ── every server alert topic has a switch in OTP Master (a missing one is never delivered) ──
    const KT = path.join(__dirname, '..', '..', 'otp-master', 'app', 'src', 'main', 'java', 'com', 'getotp', 'master', 'AlertPrefs.kt');
    if (fs.existsSync(KT)) {
        const kt = fs.readFileSync(KT, 'utf8');
        for (const [kind, topic] of Object.entries(alerts.TOPICS)) {
            assert.ok(kt.includes(`"${kind}", "${topic}"`), `OTP Master AlertPrefs must have kind "${kind}" on topic ${topic}`);
        }
    } else realLog('(no otp-master/ beside the server — AlertPrefs check skipped)');

    await sleep(400);
    const admin = (await req('POST', '/api/login', { body: { password: 'admin-pw' } })).body.token;
    assert.ok(admin, 'admin signed in');
    for (const n of ['Rahim', 'Karim', 'Sumon']) {
        assert.strictEqual((await req('POST', '/api/users', { token: admin, body: { name: n } })).status, 200, 'user ' + n);
    }
    assert.strictEqual((await req('POST', '/api/users/sumon/active', { token: admin, body: { active: false } })).status, 200);

    // ── setup: phone A, owned by Rahim, named, with SIMs and a fallback SIM ──
    assert.strictEqual((await reg(A_ID, A_INST, { sims: SIMS })).body.success, true);
    await req('POST', `/api/devices/${A_ID}/assign`, { token: admin, body: { userId: 'rahim' } });
    await req('POST', `/api/devices/${A_ID}/rename`, { token: admin, body: { name: 'Counter phone' } });
    await req('POST', `/api/devices/${A_ID}/sim`, { token: admin, body: { simNumber: '01799999999' } });
    assert.strictEqual((await req('POST', `/api/devices/${A_ID}/remove`, { token: admin })).status, 200);
    assert.strictEqual(users.isRevoked(A_ID), true);

    // ═════════════ A. REQUEST ═════════════
    // No username: plain removal, as before.
    let r = (await reg(A_ID, A_INST)).body;
    assert.strictEqual(r.revoked, true); assert.strictEqual(r.request, '');
    assert.ok(/reinstall/i.test(r.error) && /username/i.test(r.error), 'says both ways back: ' + r.error);

    // Unknown and deactivated users make NO request.
    r = (await reg(A_ID, A_INST, { claimedUser: 'nobody' })).body;
    assert.strictEqual(r.request, 'unknown_user');
    r = (await reg(A_ID, A_INST, { claimedUser: 'admin' })).body;
    assert.strictEqual(r.request, 'unknown_user', '"admin" is never a requestable user');
    r = (await reg(A_ID, A_INST, { claimedUser: 'Sumon' })).body;
    assert.strictEqual(r.request, 'inactive_user');
    assert.strictEqual((await req('GET', '/api/devices', { token: admin })).body.requests.length, 0);

    // A real user: pending, still removed, nothing forwards.
    pushes.length = 0;
    r = (await reg(A_ID, A_INST, { claimedUser: 'Karim' })).body;
    assert.strictEqual(r.revoked, true, 'a request is NOT an entry');
    assert.strictEqual(r.request, 'pending');
    assert.match(r.requestRef, /^[a-f0-9]{12}$/);
    const ref1 = r.requestRef;
    assert.strictEqual(store.forwardingFor(A_ID), false, 'no forwarding while pending');
    const sms = await req('POST', '/sms', { apiKey: 'k', body: { deviceId: A_ID, installId: A_INST,
        sender: 'X', recipient: '01711111111', message: 'Your OTP is 445566', msgId: 'r1' } });
    assert.ok(sms.body.ignored || sms.body.revoked, 'its SMS is declined while pending');
    assert.ok(!(await req('GET', '/get?number=01711111111')).body.otp, 'and nothing is served');

    // The admin is told: list, poll, push on its own topic.
    let list = (await req('GET', '/api/devices', { token: admin })).body;
    assert.strictEqual(list.requests.length, 1);
    const q = list.requests[0];
    assert.strictEqual(q.deviceId, A_ID); assert.strictEqual(q.userId, 'karim');
    assert.strictEqual(q.old.name, 'Counter phone', 'the request shows the old row');
    assert.strictEqual(q.old.userId, 'rahim');
    assert.deepStrictEqual(q.old.sims.map(s => s.number), ['01711111111', '01822222222']);
    assert.ok(!list.devices.some(d => d.id === A_ID), 'still not in the device list');
    const alert = pushes.find(p => p.action === 'admin_alert' && p.topic === alerts.TOPICS.device);
    assert.ok(alert && /asks to come back/.test(alert.data.title), 'admin push on admin_alert_device');
    assert.ok(!/0171/.test(alert.data.title + alert.data.body), 'no numbers in a push');
    assert.deepStrictEqual((await poll(A_ID, A_INST)).body.deviceRequest, { status: 'pending', ref: ref1 });

    // A restart re-sends the same ask: same request, no new alert.
    pushes.length = 0;
    r = (await reg(A_ID, A_INST, { claimedUser: 'Karim', requestRef: ref1 })).body;
    assert.strictEqual(r.request, 'pending'); assert.strictEqual(r.requestRef, ref1);
    assert.strictEqual(pushes.filter(p => p.action === 'admin_alert').length, 0, 'no second alert');

    // Admin only.
    assert.strictEqual((await req('POST', `/api/devices/${A_ID}/approve`)).status, 401);

    // DENY: stays removed; the poll and a restart say denied; no re-creation.
    pushes.length = 0;
    assert.strictEqual((await req('POST', `/api/devices/${A_ID}/deny`, { token: admin })).status, 200);
    assert.ok(pushes.some(p => p.action === 'sync' && p.topic === 'device_' + A_ID), 'the phone is woken to learn it');
    assert.strictEqual(users.isRevoked(A_ID), true);
    assert.deepStrictEqual((await poll(A_ID, A_INST)).body.deviceRequest, { status: 'denied', ref: ref1 });
    r = (await reg(A_ID, A_INST, { claimedUser: 'Karim', requestRef: ref1 })).body;
    assert.strictEqual(r.request, 'denied', 'a restart re-sending the denied ask is told so');
    assert.strictEqual((await req('GET', '/api/devices', { token: admin })).body.requests.length, 0, 'not re-created');
    assert.strictEqual((await req('POST', `/api/devices/${A_ID}/deny`, { token: admin })).status, 404, 'nothing left to deny');

    // Asking again (username typed again = no ref): a NEW request.
    r = (await reg(A_ID, A_INST, { claimedUser: 'Karim' })).body;
    assert.strictEqual(r.request, 'pending');
    assert.notStrictEqual(r.requestRef, ref1, 'a new ask has a new ref');
    const ref2 = r.requestRef;

    // ── survives a reload ──
    const snap = JSON.parse(JSON.stringify(users.snapshot()));
    users.load(snap);
    assert.strictEqual(users.listRequests().length, 1, 'the request survives a reload');
    assert.strictEqual(users.listRequests()[0].old.name, 'Counter phone', 'and so does the old row');
    assert.deepStrictEqual(users.requestStatusFor(A_ID), { status: 'pending', ref: ref2 });

    // APPROVE: back as it was, owned by the user it asked for.
    pushes.length = 0;
    const ap = await req('POST', `/api/devices/${A_ID}/approve`, { token: admin });
    assert.strictEqual(ap.status, 200, JSON.stringify(ap.body));
    assert.ok(pushes.some(p => p.action === 'sync' && p.topic === 'device_' + A_ID), 'the phone is woken');
    assert.strictEqual(users.isRevoked(A_ID), false);
    const back = users.getDevice(A_ID);
    assert.strictEqual(back.name, 'Counter phone', 'old name restored');
    assert.strictEqual(back.simNumber, '01799999999', 'fallback SIM restored');
    assert.deepStrictEqual(back.sims.map(s => s.number), ['01711111111', '01822222222'], 'SIMs restored');
    assert.strictEqual(users.ownerOf(A_ID), 'karim', 'owned by the user it asked for');
    assert.strictEqual(store.forwardingFor(A_ID), true, 'forwarding again');
    assert.strictEqual((await poll(A_ID, A_INST)).body.revoked, false, 'the poll unlocks the phone');
    assert.strictEqual((await poll(A_ID, A_INST)).body.deviceRequest, null);
    r = (await reg(A_ID, A_INST, { claimedUser: 'Karim', requestRef: ref2 })).body;
    assert.strictEqual(r.success, true, 'and it registers normally');
    assert.strictEqual(r.claimStatus, 'assigned');
    assert.strictEqual((await req('POST', `/api/devices/${A_ID}/approve`, { token: admin })).status, 404, 'decided once');

    // Approve refuses a user deactivated meanwhile.
    await req('POST', `/api/devices/${A_ID}/remove`, { token: admin });
    await reg(A_ID, A_INST, { claimedUser: 'Rahim' });
    await req('POST', '/api/users/rahim/active', { token: admin, body: { active: false } });
    const stale = await req('POST', `/api/devices/${A_ID}/approve`, { token: admin });
    assert.strictEqual(stale.status, 409, 'a deactivated user cannot be given a phone');
    assert.strictEqual(users.isRevoked(A_ID), true, 'and nothing changed');
    await req('POST', '/api/users/rahim/active', { token: admin, body: { active: true } });

    // ═════════════ B. RETURNED (reinstall) ═════════════
    assert.strictEqual((await reg(B_ID, B_INST, { sims: SIMS })).body.success, true);
    await req('POST', `/api/devices/${B_ID}/assign`, { token: admin, body: { userId: 'rahim' } });
    await req('POST', `/api/devices/${B_ID}/rename`, { token: admin, body: { name: 'Front desk' } });
    await req('POST', `/api/devices/${B_ID}/sim`, { token: admin, body: { simNumber: '01788888888' } });
    await req('POST', `/api/devices/${B_ID}/remove`, { token: admin });
    // Reinstall: new installId lifts it, as before — NEW and unassigned.
    pushes.length = 0;
    r = (await reg(B_ID, B_INST2)).body;
    assert.strictEqual(r.success, true, 'a reinstall still lifts the removal');
    assert.strictEqual(r.assigned, false, 'and comes back unassigned');
    let nb = users.getDevice(B_ID);
    assert.notStrictEqual(nb.name, 'Front desk', 'old name NOT restored by itself');
    assert.strictEqual(nb.simNumber, null, 'old fallback SIM NOT restored by itself');
    const ret = pushes.find(p => p.action === 'admin_alert' && p.topic === alerts.TOPICS.device);
    assert.ok(ret && /reinstalled/.test(ret.data.title), 'admin told it was reinstalled');
    list = (await req('GET', '/api/devices', { token: admin })).body;
    assert.strictEqual(list.returned.length, 1);
    assert.strictEqual(list.returned[0].old.name, 'Front desk');
    assert.strictEqual(list.returned[0].listed, true);

    // Survives a reload.
    users.load(JSON.parse(JSON.stringify(users.snapshot())));
    assert.strictEqual(users.listReturned().length, 1, 'the returned notice survives a reload');

    // REACTIVATE.
    pushes.length = 0;
    const re = await req('POST', `/api/devices/${B_ID}/reactivate`, { token: admin });
    assert.strictEqual(re.status, 200, JSON.stringify(re.body));
    assert.strictEqual(re.body.owner, 'Rahim');
    nb = users.getDevice(B_ID);
    assert.strictEqual(nb.name, 'Front desk', 'old name restored');
    assert.strictEqual(nb.simNumber, '01788888888', 'old fallback SIM restored');
    assert.strictEqual(users.ownerOf(B_ID), 'rahim', 'old owner restored');
    assert.ok(pushes.some(p => p.action === 'set_username' && p.topic === 'device_' + B_ID),
        'the owner is pushed to the phone like Push username');
    assert.strictEqual(users.listReturned().length, 0, 'notice gone');
    assert.strictEqual((await req('POST', `/api/devices/${B_ID}/reactivate`, { token: admin })).status, 404);

    // DISMISS: notice only; the device stays as it is.
    await req('POST', `/api/devices/${B_ID}/remove`, { token: admin });
    await reg(B_ID, '4444444444444444');
    assert.strictEqual(users.listReturned().length, 1);
    assert.strictEqual((await req('POST', `/api/devices/${B_ID}/dismiss-returned`, { token: admin })).body.success, true);
    assert.strictEqual(users.listReturned().length, 0);
    assert.ok(users.getDevice(B_ID), 'the device itself stays');
    assert.strictEqual(users.ownerOf(B_ID), users.ADMIN_ID, 'unassigned, as a reinstall leaves it');

    // A notice older than a week goes on the hourly sweep; the device does not.
    await req('POST', `/api/devices/${B_ID}/remove`, { token: admin });
    await reg(B_ID, '5555555555555555');
    assert.strictEqual(users.listReturned().length, 1);
    users.sweepInactive(Date.now() + 8 * 86_400_000);   // 8 days on: past the notice's week, inside the device's 15
    assert.strictEqual(users.listReturned().length, 0, 'a notice older than a week is dropped');
    assert.ok(users.getDevice(B_ID), 'the device itself is not swept');

    // A removal from before 4.45.0 (no row): approve gives a fresh row for the user.
    const s2 = users.snapshot();
    s2.revokedDevices.push({ id: 'dddddddddddddddd', at: Date.now(), installId: '6666666666666666', name: 'Old', model: 'M' });
    users.load(JSON.parse(JSON.stringify(s2)));
    r = (await reg('dddddddddddddddd', '6666666666666666', { claimedUser: 'Karim' })).body;
    assert.strictEqual(r.request, 'pending', 'an old removal can ask too');
    assert.strictEqual(users.listRequests().find(x => x.deviceId === 'dddddddddddddddd').old, null, 'nothing to restore');
    assert.strictEqual((await req('POST', '/api/devices/dddddddddddddddd/approve', { token: admin })).status, 200);
    assert.strictEqual(users.ownerOf('dddddddddddddddd'), 'karim');

    realLog('ok — removed phones come back only through the admin: request/approve/deny and reinstall/reactivate');
    process.exit(0);
})().catch(e => { realLog('FAIL:', e.message); realLog(e.stack.split('\n').slice(1, 3).join('\n')); process.exit(1); });
