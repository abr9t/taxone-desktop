/**
 * Reading Retry-After (Batch DT3, src/retry-after.js), and the message the
 * API client gives a 429 (what the confirm window shows).
 *
 * No test framework — run with `node test/retry-after.test.js`.
 */
const assert = require('assert');
const { retryAfterMs, retryAfterHeader, isTooManyRequests, DEFAULT_WAIT_MS, MAX_WAIT_MS, MIN_WAIT_MS } = require('../src/retry-after');

let passed = 0;
function ok(name) { console.log(`  ok  ${name}`); passed++; }

const NOW = Date.parse('2026-12-17T21:00:00Z');

assert.strictEqual(retryAfterMs('40', NOW), 40000);
assert.strictEqual(retryAfterMs(' 7 ', NOW), 7000);
assert.strictEqual(retryAfterMs(12, NOW), 12000);
assert.strictEqual(retryAfterMs(['3', '9'], NOW), 3000);
ok('seconds, as a string, a number or the first of several');

assert.strictEqual(retryAfterMs('Thu, 17 Dec 2026 21:01:30 GMT', NOW), 90000);
assert.strictEqual(retryAfterMs('Thu, 17 Dec 2026 20:00:00 GMT', NOW), MIN_WAIT_MS, 'a date in the past waits the minimum');
ok('an HTTP date');

for (const bad of [undefined, null, '', '   ', 'soon', '-5', '1.5', {}]) {
    assert.strictEqual(retryAfterMs(bad, NOW), DEFAULT_WAIT_MS, JSON.stringify(bad));
}
assert.strictEqual(retryAfterMs('0', NOW), MIN_WAIT_MS);
assert.strictEqual(retryAfterMs('86400', NOW), MAX_WAIT_MS);
ok('missing or unreadable: 30 s; always between 1 s and 5 min');

assert.strictEqual(retryAfterHeader({ response: { headers: { 'retry-after': '5' } } }), '5');
assert.strictEqual(retryAfterHeader({ response: { headers: { get: n => (n === 'retry-after' ? '6' : undefined) } } }), '6');
assert.strictEqual(retryAfterHeader({ response: {} }), undefined);
assert.strictEqual(retryAfterHeader(new Error('x')), undefined);
assert.strictEqual(isTooManyRequests({ response: { status: 429 } }), true);
assert.strictEqual(isTooManyRequests({ response: { status: 500 } }), false);
assert.strictEqual(isTooManyRequests(null), false);
ok('the header from a plain or AxiosHeaders object; 429 only');

// The API client's message for a 429: what the confirm window shows.
(async () => {
    const { installStubs } = require('./helpers/stubs');
    const stubs = installStubs({});
    let uploader;
    try {
        uploader = require('../src/uploader');
    } finally {
        stubs.restore();
    }
    const client = uploader.createApiClient('https://caputa.quework.app', 'tok');
    const rejected = client.interceptors.response.handlers[0].rejected;
    const err = Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, headers: { 'retry-after': '20' } } });
    await assert.rejects(rejected(err), e => e === err && e.message === 'Quework is busy right now. Try again in 20 seconds.' && e.response.status === 429);
    const other = Object.assign(new Error('Request failed with status code 500'), { response: { status: 500, headers: {} } });
    await assert.rejects(rejected(other), e => e.message === 'Request failed with status code 500');
    const ended = Object.assign(new Error('401'), { response: { status: 401 } });
    await assert.rejects(rejected(ended), e => /^Your sign-in has ended\./.test(e.message));
    const locked = Object.assign(new Error('403'), { response: { status: 403 } });
    await assert.rejects(rejected(locked), e => e.message === '403');
    ok('the API client names a 429 and a 401, and keeps the response; other errors are left alone');

    console.log(`\n${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
