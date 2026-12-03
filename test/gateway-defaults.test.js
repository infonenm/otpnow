/**
 * test/gateway-defaults.test.js — server 4.44.5: with GATEWAYS UNSET, every
 * endpoint the Payment Auto Fill userscript calls exists.
 *
 * The script calls /bkash, /rocket, /dgepayebl, /dutchbanglavisa (DBBL card),
 * /ific and /nagad. Only the first three existed; the other three were 404s,
 * which the script read as "no OTP yet". gateway.test.js sets GATEWAYS, so it
 * never exercised the built-in list — this file does.
 *
 * Also pins that adding aliases changed nothing else: /get, /health and an
 * unknown path behave as before.
 *
 * Run: node test/gateway-defaults.test.js
 */

const assert = require('assert');
const fs = require('fs');
const STATE = '/tmp/gw-defaults-state.json';
try { fs.unlinkSync(STATE); } catch (e) {}

Object.assign(process.env, { API_KEY: 'k', DASHBOARD_PASSWORD: 'p', PORT: '3993', STATE_FILE: STATE });
delete process.env.GATEWAYS;     // the point of this file: the built-in list
delete process.env.GET_KEY;

const real = console.log; console.log = () => {};
require('../server.js');
console.log = real;

const B = 'http://127.0.0.1:3993';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const J = (p, o) => fetch(B + p, o).then(async r => ({ s: r.status, h: r.headers, b: await r.json().catch(() => null) }));
const post = (sender, to, msg) => J('/sms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'k' },
    body: JSON.stringify({ sender, recipient: to, message: msg, arrivedAt: Date.now() })
});

const N = '01733008855';
const ALL = ['bkash', 'rocket', 'dgepayebl', 'dutchbanglavisa', 'ific', 'nagad'];

(async () => {
    await sleep(400);

    // ── every script endpoint exists, answers JSON, and is CORS-open like /get ──
    for (const ep of ALL) {
        const r = await J(`/${ep}?number=${N}`);
        assert.strictEqual(r.s, 200, `/${ep} must not 404`);
        assert.ok(r.b && r.b.success === false && r.b.otp === '', `/${ep}: no OTP yet → {success:false, otp:""}`);
        assert.strictEqual(r.h.get('access-control-allow-origin'), '*', `/${ep} must be CORS-open like /get`);
    }

    // ── each new alias serves an OTP (unscoped: any sender), consume-on-read ──
    const codes = { dutchbanglavisa: '531246', ific: '642357', nagad: '753468' };
    for (const [ep, code] of Object.entries(codes)) {
        await post('TestBank', N, `Your OTP is ${code}`);
        const got = await J(`/${ep}?number=${N}`);
        assert.strictEqual(got.b.otp, code, `/${ep} must serve the latest OTP`);
        assert.strictEqual((await J(`/${ep}?number=${N}`)).b.success, false, `/${ep} consumes on read, like /get`);
    }

    // ── long-poll on a new alias ──
    const parked = J(`/ific?number=${N}&wait=10`);
    await sleep(150);
    const t0 = Date.now();
    await post('IFIC', N, 'Your OTP is 864579');
    assert.strictEqual((await parked).b.otp, '864579', '/ific long-poll must deliver');
    assert.ok(Date.now() - t0 < 500, 'and deliver immediately');

    // ── nothing else moved ──
    await post('X', N, 'Your OTP is 975680');
    assert.strictEqual((await J(`/get?number=${N}`)).b.otp, '975680', '/get unchanged');
    assert.strictEqual((await J('/health')).s, 200, '/health unchanged');
    const unknown = await J('/notagateway?number=' + N);
    assert.strictEqual(unknown.s, 404, 'an unknown path is still a JSON 404');
    assert.ok(unknown.b, 'still JSON');

    console.log('ok — all six Payment Auto Fill endpoints exist by default; /get and /health unchanged');
    process.exit(0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
