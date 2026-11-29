/**
 * test/scope-ui.test.js — server 4.44.3: one user picker scopes the dashboard.
 *
 * The admin's top-bar picker (#commandTarget) decides what Inbox, the number
 * filter, the stat tiles, Send SMS (sender SIMs + outbox) show — and "Clear
 * finished" clears only the picked user's jobs, by id, never {all:true}.
 * The real functions are EXTRACTED from the page and run against fakes.
 *
 * Run: node test/scope-ui.test.js
 */
const assert = require('assert');
const fs = require('fs');
const html = fs.readFileSync(__dirname + '/../public/index.html', 'utf8');

function extractFunction(src, name) {
    const start = src.search(new RegExp('(async )?function ' + name + '\\('));
    assert.ok(start >= 0, name + '() not found in the dashboard');
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error('unbalanced ' + name);
}

const FNS = ['commandTargetValue', 'inScope', 'scopeName', 'jobInScope', 'renderAll',
             'scopedSenders', 'pickScopedSender', 'currentSender', 'clearOutbox'];

function harness(target) {
    const els = {};
    const el = id => (els[id] = els[id] || { value: '', innerHTML: '', classList: { contains: () => false } });
    el('commandTarget').value = target;
    const lists = {};
    const posted = [];
    const env = {
        document: { getElementById: el },
        me: { userId: 'admin', role: 'admin' },
        identity: { userList: [{ id: 'u1', name: 'GhostPrime' }, { id: 'u2', name: 'Rahim' }] },
        allMessages: {
            a: { id: 'a', userId: 'u1', recipient: '01711111111', sender: 'IVAC', status: 'pending' },
            b: { id: 'b', userId: 'u2', recipient: '01822222222', sender: 'IVAC', status: 'pending' },
            c: { id: 'c', userId: 'u1', recipient: '01733333333', sender: 'bKash', status: 'used' },
            d: { id: 'd', userId: 'admin', recipient: '01944444444', sender: 'X', status: 'used' },
        },
        sendOpts: { senders: [
            { deviceId: 'd1', slot: 1, ownerId: 'u1', ok: true },
            { deviceId: 'd2', slot: 1, ownerId: 'u2', ok: true },
        ] },
        outboxJobs: {
            j1: { id: 'j1', createdBy: 'admin', fromOwner: 'u1', status: 'delivered' },
            j2: { id: 'j2', createdBy: 'u2', fromOwner: 'u2', status: 'failed' },
            j3: { id: 'j3', createdBy: 'u1', fromOwner: 'u2', status: 'sent' },
        },
        OB_CLEARABLE: new Set(['delivered', 'failed', 'sent']),
    };
    const src = FNS.map(n => extractFunction(html, n)).join('\n');
    const f = new Function(...Object.keys(env),
        'performance', 'renderList', 'updateNumberFilter', 'startExpiryTimer', 'renderStats', 'cardById',
        'lastRenderEnd', 'lastRenderCost', 'askConfirm', 'fetch', 'authHeaders', 'notify', 'loadOutbox',
        'loadSendOptions', 'doLogout', 'describeFailure', 'sendFromKey',
        src + '\nreturn { inScope, jobInScope, scopeName, renderAll, scopedSenders, pickScopedSender,'
            + ' currentSender, clearOutbox, key: () => sendFromKey };')(
        ...Object.values(env),
        { now: () => 0 }, (id, cid, items) => { lists[id] = items.map(x => x.id).sort(); },
        nums => { lists.numbers = Array.from(nums).sort(); }, () => {}, () => {}, null, 0, 0,
        async () => true,
        async (url, o) => { posted.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({ cleared: 1 }) }; },
        () => ({}), () => {}, () => {}, () => {}, () => {}, async () => '', '');
    // usedList's offsetHeight read
    el('usedList').offsetHeight = 0;
    el('searchInput').value = '';
    el('numberFilter').value = '';
    return { f, lists, posted, els };
}

// ── Inbox ────────────────────────────────────────────────────────
let h = harness('all');
h.f.renderAll();
assert.deepStrictEqual(h.lists.pendingList, ['a', 'b'], 'All users: every pending message');
assert.deepStrictEqual(h.lists.usedList, ['c', 'd']);

h = harness('u1');
h.f.renderAll();
assert.deepStrictEqual(h.lists.pendingList, ['a'], 'GhostPrime: only his pending');
assert.deepStrictEqual(h.lists.usedList, ['c'], 'GhostPrime: only his finished');
assert.deepStrictEqual(h.lists.numbers, ['01711111111', '01733333333'], 'number filter offers only his numbers');
assert.strictEqual(h.f.scopeName(), 'GhostPrime');

// A number filter left on another user's number does not blank the list.
h = harness('u1');
h.els.numberFilter.value = '01822222222';
h.f.renderAll();
assert.deepStrictEqual(h.lists.pendingList, ['a'], 'stale number filter is ignored, not applied');

// ── Send SMS: sender SIMs ────────────────────────────────────────
h = harness('u2');
assert.deepStrictEqual(h.f.scopedSenders().map(s => s.deviceId), ['d2'], 'only Rahim\'s SIMs offered');
h.f.pickScopedSender();
assert.strictEqual(h.f.key(), 'd2|1', 'the auto-picked SIM is in scope');
assert.strictEqual(h.f.currentSender().deviceId, 'd2');

h = harness('all');
assert.strictEqual(h.f.scopedSenders().length, 2, 'All users: every SIM');

// ── Outbox: a job belongs to its creator AND to the SIM's owner ───
h = harness('u1');
assert.deepStrictEqual(['j1', 'j2', 'j3'].filter(id => h.f.jobInScope({
    j1: { createdBy: 'admin', fromOwner: 'u1' }, j2: { createdBy: 'u2', fromOwner: 'u2' },
    j3: { createdBy: 'u1', fromOwner: 'u2' } }[id])), ['j1', 'j3']);

// ── Clear finished: scoped → by id; All users → {all:true} ───────
(async () => {
    h = harness('u2');
    await h.f.clearOutbox();
    assert.deepStrictEqual(h.posted[0], { jobIds: ['j2', 'j3'] }, 'scoped clear names only Rahim\'s jobs');
    h = harness('all');
    await h.f.clearOutbox();
    assert.deepStrictEqual(h.posted[0], { all: true }, 'All users clears as before');
    console.log('scope-ui: all passed');
})().catch(e => { console.error(e); process.exit(1); });
