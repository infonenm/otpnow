/**
 * test/teach-suggest.test.js — auto-teach suggestions, end to end (server 4.44.5).
 *
 * 4.44.0 built the server side (a sender with no rule, read by the universal
 * reader, gets a verified rule queued for one-click approval) but nothing
 * showed it: the dashboard never read `suggestions`, never listened for
 * `teach_suggestion` and never called apply/dismiss, and no test covered it.
 *
 * This pins: the suggestion is queued and broadcast; admin-only; Add writes the
 * rule + taught example and empties the list; Dismiss removes; a suggestion
 * made stale by a manual rule is gone (404), never applied; and the dashboard
 * actually wires all of it.
 *
 * Run: node test/teach-suggest.test.js
 */

const assert = require('assert');
const http   = require('http');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

process.env.DASHBOARD_PASSWORD = 'admin-pw';
process.env.API_KEY            = 'test-key';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'getotp-suggest-'));
process.env.STATE_FILE         = path.join(DIR, 's.json');
process.env.PORT               = '3995';
delete process.env.GATEWAYS;

const fcm = require('../lib/fcm');
fcm.send = async () => {};

const realLog = console.log;
console.log = () => {};
require('../server.js');

function req(method, p, { body, token, apiKey } = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = {};
        if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
        if (token)  headers.Authorization = 'Bearer ' + token;
        if (apiKey) headers['X-Api-Key'] = apiKey;
        const r = http.request({ host: '127.0.0.1', port: 3995, method, path: p, headers }, res => {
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
const SIM = '01719749470';
const FB  = 'Your Facebook confirmation code: 445566';
const GP  = 'Your Gpay login code: 778899';

(async () => {
    // ── the dashboard wires it (the 4.44.0 gap) ──
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    for (const needle of ["addEventListener('teach_suggestion'", "'/api/teach/suggestions/apply'",
                          "'/api/teach/suggestions/dismiss'", 'id="teachSuggestList"', 'teachState.suggestions']) {
        assert.ok(html.includes(needle), 'dashboard must contain ' + needle);
    }

    await sleep(300);
    const admin = (await req('POST', '/api/login', { body: { password: 'admin-pw' } })).body.token;
    assert.ok(admin);

    // Admin only.
    assert.strictEqual((await req('POST', '/api/teach/suggestions/apply', { body: { ref: 'x' } })).status, 401);
    assert.strictEqual((await req('POST', '/api/teach/suggestions/dismiss', { body: { ref: 'x' } })).status, 401);

    // DEFAULT that cannot read these texts — universal reads them.
    const save = await req('POST', '/api/filters', { token: admin, body: { filters: [
        { phoneNumber: 'DEFAULT', patterns: ['\\bis\\s+(\\d{4,8})\\b'] }] } });
    assert.strictEqual(save.status, 200);

    for (const [sender, msg, id] of [['Facebook', FB, 's-1'], ['Gpay', GP, 's-2']]) {
        const r = await req('POST', '/sms', { apiKey: 'test-key', body: { sender, recipient: SIM, message: msg, msgId: id } });
        assert.strictEqual(r.status, 200);
    }
    // The code is served at once — a suggestion never delays an OTP.
    assert.strictEqual((await req('GET', '/get?number=' + SIM)).body.otp, '778899');

    // Queued ~5 s after arrival.
    await sleep(5600);
    let st = (await req('GET', '/api/teach', { token: admin })).body;
    assert.strictEqual(st.suggestions.length, 2, 'one suggestion per new sender');
    const fb = st.suggestions.find(s => s.rule === 'Facebook');
    const gp = st.suggestions.find(s => s.rule === 'Gpay');
    assert.ok(fb && gp);
    assert.strictEqual(fb.code, '445566');
    assert.match(fb.ref, /^[0-9a-f]+$/, 'ref is server hex — safe in a data- attribute');

    // Bad input.
    assert.strictEqual((await req('POST', '/api/teach/suggestions/apply', { token: admin, body: {} })).status, 400);
    assert.strictEqual((await req('POST', '/api/teach/suggestions/apply', { token: admin, body: { ref: 'nope' } })).status, 404);

    // Add.
    const ap = await req('POST', '/api/teach/suggestions/apply', { token: admin, body: { ref: fb.ref } });
    assert.strictEqual(ap.status, 200, JSON.stringify(ap.body));
    assert.strictEqual(ap.body.code, '445566');
    st = (await req('GET', '/api/teach', { token: admin })).body;
    assert.ok(st.rules.includes('Facebook'), 'the rule now exists');
    assert.ok(st.examples.some(e => e.rule === 'Facebook' && e.code === '445566'), 'the SMS is kept as a taught example');
    assert.ok(!st.suggestions.some(s => s.rule === 'Facebook'), 'the added suggestion is gone');

    // The new rule reads the next Facebook SMS by itself (not via universal).
    await req('POST', '/sms', { apiKey: 'test-key', body: { sender: 'Facebook', recipient: SIM,
        message: 'Your Facebook confirmation code: 112233', msgId: 's-3' } });
    assert.strictEqual((await req('GET', '/get?number=' + SIM)).body.otp, '112233');

    // Stale: a manual rule for Gpay makes its suggestion disappear — never applied twice.
    // Same process as the server: read the running filters from the store.
    const filters = require('../lib/store').getSettings().filters;
    assert.ok(Array.isArray(filters) && filters.some(r => r.phoneNumber === 'Facebook'), 'filters readable');
    const s2 = await req('POST', '/api/filters', { token: admin, body: { filters: filters.concat(
        [{ phoneNumber: 'Gpay', patterns: ['code:\\s*(\\d{4,8})'] }]) } });
    assert.strictEqual(s2.status, 200, JSON.stringify(s2.body));
    st = (await req('GET', '/api/teach', { token: admin })).body;
    assert.ok(!st.suggestions.some(s => s.rule === 'Gpay'), 'a sender that now has a rule has no suggestion');
    assert.strictEqual((await req('POST', '/api/teach/suggestions/apply', { token: admin, body: { ref: gp.ref } })).status, 404);

    // Dismiss.
    await req('POST', '/sms', { apiKey: 'test-key', body: { sender: 'Shop', recipient: SIM,
        message: 'Your Shop login code: 556677', msgId: 's-4' } });
    await sleep(5600);
    st = (await req('GET', '/api/teach', { token: admin })).body;
    const shop = st.suggestions.find(s => s.rule === 'Shop');
    assert.ok(shop, 'Shop suggested');
    const dm = await req('POST', '/api/teach/suggestions/dismiss', { token: admin, body: { ref: shop.ref } });
    assert.strictEqual(dm.body.success, true);
    st = (await req('GET', '/api/teach', { token: admin })).body;
    assert.ok(!st.suggestions.some(s => s.rule === 'Shop'), 'dismissed');
    assert.ok(!st.rules.includes('Shop'), 'and no rule was added');

    realLog('ok — suggestions are queued, shown, added, dismissed, and never applied stale');
    process.exit(0);
})().catch(e => { realLog('FAIL:', e.message); process.exit(1); });
