/**
 * test/toggle-role.test.js — server 4.44.2: a user never sees the global switch.
 *
 * ROOT CAUSE pinned here: updateToggleBtn() rewrote the button's className,
 * which dropped `admin-only`. On sign-in it runs (via applySettingsSnapshot)
 * BEFORE applyRole(), so applyRole's `.admin-only` query no longer matched the
 * button and every general user saw "Forwarding ON/OFF". Their only control is
 * #overrideBtn ("Turn my phones on").
 *
 * The real functions are EXTRACTED from the page (the method xss.test.js and
 * send-ui.test.js use) and run against a minimal fake DOM, in the real order.
 *
 * Run: node test/toggle-role.test.js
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

// The button must be marked admin-only in the markup itself.
const markup = html.match(/<button id="forwardToggleBtn"[^>]*>/);
assert.ok(markup, 'forwardToggleBtn markup not found');
assert.ok(/class="[^"]*\badmin-only\b/.test(markup[0]), 'forwardToggleBtn must carry admin-only');

// ── minimal fake DOM ─────────────────────────────────────────────
function makeEl(classes) {
    const set = new Set(classes);
    return {
        style: { display: '' }, disabled: false, title: '', textContent: '',
        classList: {
            toggle(c, on) { if (on === undefined ? !set.has(c) : on) set.add(c); else set.delete(c); },
            contains: c => set.has(c),
        },
        get className() { return [...set].join(' '); },
        set className(v) { set.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => set.add(c)); },
    };
}

function run(role, globalForwarding) {
    const btn = makeEl(['forward-toggle-btn', 'disabled', 'admin-only']);
    const who = makeEl(['whoami']);
    const document = {
        getElementById: id => (id === 'forwardToggleBtn' ? btn : who),
        querySelectorAll: sel => (sel === '.admin-only' && btn.classList.contains('admin-only') ? [btn] : []),
    };
    const src = extractFunction(html, 'updateToggleBtn') + '\n' + extractFunction(html, 'applyRole');
    const ctx = new Function('document', 'me', 'globalForwarding', 'toggleInFlight',
        'fillTargetDropdown', 'loadKeepOnline', 'renderOverrideButton',
        src + '\nreturn { updateToggleBtn, applyRole };');
    const me = { userId: role === 'admin' ? 'admin' : 'GhostPrime', role };
    const f = ctx(document, me, globalForwarding, false, () => {}, () => {}, () => {});
    // Sign-in order: applySettingsSnapshot → updateToggleBtn, THEN applyRole.
    f.updateToggleBtn();
    f.applyRole();
    // And a later settings_change from the stream.
    f.updateToggleBtn();
    return btn;
}

for (const on of [true, false]) {
    const u = run('user', on);
    assert.strictEqual(u.style.display, 'none', `user must not see the global toggle (forwarding ${on})`);
    assert.ok(u.classList.contains('admin-only'), 'admin-only class must survive updateToggleBtn');

    const a = run('admin', on);
    assert.strictEqual(a.style.display, '', `admin must see the global toggle (forwarding ${on})`);
    assert.ok(a.classList.contains(on ? 'enabled' : 'disabled'), 'state class set');
    assert.ok(!a.classList.contains(on ? 'disabled' : 'enabled'), 'opposite state class cleared');
    assert.strictEqual(a.textContent, on ? 'Forwarding ON' : 'Forwarding OFF');
}

console.log('toggle-role: all passed');
