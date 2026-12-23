/**
 * Standalone test for src/sign-in-request.js: the one-time code of a browser
 * sign-in, and the firm name shown before connecting.
 *
 * No test framework — run with `node test/sign-in-request.test.js`.
 */
const assert = require('assert');
const { createSignInRequests, cleanFirmName, LIFETIME_MS } = require('../src/sign-in-request');

const A = 'https://caputa.quework.app';
const B = 'https://otherfirm.quework.app';

let passed = 0;
function ok(name) {
    console.log(`  ok  ${name}`);
    passed++;
}

let time = 1000;
const make = () => createSignInRequests({ now: () => time });

{
    const r = make();
    const code = r.start(A);
    assert.match(code, /^[A-Za-z0-9_-]{43}$/, '256 random bits, in the form the web app accepts');
    assert.notStrictEqual(make().start(A), code, 'random each time');
    assert.deepStrictEqual(r.use(code, A), { ok: true });
    assert.deepStrictEqual(r.use(code, A), { ok: false, reason: 'none' });
    ok('a code works once');
}
{
    const r = make();
    assert.deepStrictEqual(r.use('x', A), { ok: false, reason: 'none' });
    const code = r.start(A);
    for (const bad of [null, undefined, '', 'x', `${code}x`, 'A'.repeat(43)]) {
        assert.deepStrictEqual(r.use(bad, A), { ok: false, reason: 'code' });
    }
    assert.deepStrictEqual(r.use(code, B), { ok: false, reason: 'server' });
    assert.deepStrictEqual(r.use(code, A), { ok: true }, 'wrong answers do not use it up');
    ok('a wrong code or server is refused and leaves the request alone');
}
{
    const r = make();
    const code = r.start(A);
    time += LIFETIME_MS - 1;
    assert.strictEqual(r.start(A), code, 'the same server keeps the code');
    time += LIFETIME_MS - 1;
    assert.deepStrictEqual(r.use(code, A), { ok: true }, 'and clicking again restarts the 15 minutes');

    const late = r.start(A);
    time += LIFETIME_MS;
    assert.deepStrictEqual(r.use(late, A), { ok: false, reason: 'expired' });
    const next = r.start(A);
    time += LIFETIME_MS;
    assert.notStrictEqual(r.start(A), next, 'an expired code is not handed out again');
    ok('a code lasts 15 minutes from the last click');
}
{
    const r = make();
    const first = r.start(A);
    const second = r.start(B);
    assert.notStrictEqual(second, first);
    assert.deepStrictEqual(r.use(first, A), { ok: false, reason: 'code' });
    assert.deepStrictEqual(r.use(second, B), { ok: true });
    const third = r.start(A);
    r.clear();
    assert.deepStrictEqual(r.use(third, A), { ok: false, reason: 'none' });
    ok('another server replaces the request; clear() ends it');
}
{
    assert.strictEqual(cleanFirmName("O'Neil & Sons, Müller 税務"), "O'Neil & Sons, Müller 税務");
    assert.strictEqual(cleanFirmName('  A\r\n\tB\u2028C\u0000 '), 'A B C');
    assert.strictEqual(cleanFirmName('A\u202eB\u2066C\u200fD'), 'A B C D');
    assert.strictEqual(cleanFirmName('\u202e\n'), '');
    assert.strictEqual(cleanFirmName(null), '');
    assert.strictEqual(Array.from(cleanFirmName('😀'.repeat(200))).length, 80);
    ok('firm names are shown on one line, without control or direction characters, at most 80 long');
}

console.log('');
console.log(`${passed} passed`);
