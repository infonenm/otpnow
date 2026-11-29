/**
 * test/device-scope.test.js — server 4.44.2: the user picker scopes Devices.
 *
 * Picking a user in the top-bar dropdown (#commandTarget) must show only that
 * user's phones on the Devices page — by assigned userId OR resolved owner
 * (effectiveOwner, e.g. an accepted claim). "All users" shows every phone.
 * renderDevices() is EXTRACTED from the page and run with a fake DOM.
 *
 * Run: node test/device-scope.test.js
 */
const assert = require('assert');
const fs = require('fs');
const html = fs.readFileSync(__dirname + '/../public/index.html', 'utf8');

function extractFunction(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + '() not found in the dashboard');
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error('unbalanced ' + name);
}

const users = [{ id: 'u1', name: 'GhostPrime', active: true }, { id: 'u2', name: 'Rahim', active: true },
               { id: 'u3', name: 'Empty', active: true }];
const now = Date.now();
const devices = [
    { id: 'd1', name: 'A', userId: 'u1', effectiveOwner: 'u1', lastSeen: now },
    { id: 'd2', name: 'B', userId: 'u2', effectiveOwner: 'u2', lastSeen: now },
    { id: 'd3', name: 'C', userId: null, effectiveOwner: 'u1', lastSeen: now },      // accepted claim
    { id: 'd4', name: 'D', userId: null, effectiveOwner: 'admin', lastSeen: now },   // unassigned
    { id: 'd5', name: 'E', userId: 'u1', effectiveOwner: 'u1', lastSeen: 0, inactive: true },
];

function render(target, showInactive) {
    const els = {};
    const el = id => (els[id] = els[id] || { innerHTML: '', textContent: '', hidden: false, style: {}, checked: false });
    el('showInactive').checked = !!showInactive;
    const document = { getElementById: el };
    const fn = new Function('document', 'window', 'esc', 'findOldCopies', 'deviceCard', 'setCount',
        'watchDevicesFor', 'commandTargetValue',
        extractFunction(html, 'renderDevices') + '\nreturn renderDevices;')(
        document, {}, s => String(s), () => new Map(),
        d => `<card ${d.id}>`, (id, n) => { el(id).textContent = n; }, () => {}, () => target);
    fn(devices, users);
    const shown = (els.devicesList.innerHTML.match(/<card (\w+)>/g) || []).map(s => s.slice(6, -1)).sort();
    return { shown, els };
}

let r = render('all');
assert.deepStrictEqual(r.shown, ['d1', 'd2', 'd3', 'd4'], 'All users shows every active device');
assert.strictEqual(r.els.devicesScope.hidden, true, 'no scope label for All users');

r = render('u1');
assert.deepStrictEqual(r.shown, ['d1', 'd3'], 'GhostPrime: assigned + claimed only');
assert.strictEqual(r.els.devicesCount.textContent, 2);
assert.strictEqual(r.els.inactiveCount.textContent, 1, 'inactive count is per user');
assert.ok(r.els.devicesScope.textContent.includes('GhostPrime'), 'scope label names the user');

r = render('u1', true);
assert.deepStrictEqual(r.shown, ['d1', 'd3', 'd5'], 'Show inactive stays within the user');

r = render('u2');
assert.deepStrictEqual(r.shown, ['d2'], 'Rahim sees only his phone');
assert.strictEqual(r.els.inactiveCount.textContent, 0);

r = render('u3');
assert.deepStrictEqual(r.shown, []);
assert.ok(r.els.devicesList.innerHTML.includes('Empty has no devices yet'), 'empty state names the user');

console.log('device-scope: all passed');
