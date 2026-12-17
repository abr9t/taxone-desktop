/**
 * The tray's shared state (Batch DT3, src/tray-state.js): what the flyout,
 * the right-click menu and the tooltip show, from main.js's inputs.
 *
 * No test framework — run with `node test/tray-state.test.js`.
 */
const assert = require('assert');
const { buildTrayState, nativeMenuTemplate, trayTooltip, relativeTime, resumeText, folderName } = require('../src/tray-state');

let passed = 0;
function ok(name) { console.log(`  ok  ${name}`); passed++; }

const NOW = Date.parse('2026-12-17T21:00:00Z');
const stats = (o = {}) => ({ total: 0, completed: 0, failed: 0, pending: 0, uploading: 0, skipped: 0, queueStatus: 'idle', resumeAt: null, lastError: null, ...o });
const base = (o = {}) => ({
    version: '1.5.0', serverHost: 'caputa.quework.app', connection: 'watching',
    watchPath: 'C:\\Users\\a\\TaxoneWatch', waitingConfirm: 0, directUploads: 0,
    queue: stats(), update: { downloadedVersion: null, checking: false }, recent: [],
    autoLaunch: { on: true, disabledElsewhere: false }, now: NOW, ...o,
});
const ids = s => s.rows.map(r => r.id);

// ─── All good ─────────────────────────────────────────────────────
{
    const s = buildTrayState(base());
    assert.strictEqual(s.status.kind, 'ok');
    assert.strictEqual(s.status.title, 'Watching for files');
    assert.strictEqual(s.attention, false);
    assert.deepStrictEqual(s.rows, []);
    assert.deepStrictEqual(s.watchFolder, { path: 'C:\\Users\\a\\TaxoneWatch', name: 'TaxoneWatch' });
    ok('nothing pending: watching, no rows, no attention');
}

// ─── Each attention row on its own, and its action ───────────────
{
    const waiting = buildTrayState(base({ waitingConfirm: 3 }));
    assert.deepStrictEqual(ids(waiting), ['waiting']);
    assert.strictEqual(waiting.rows[0].text, '3 files waiting to be filed');
    assert.strictEqual(waiting.rows[0].actions[0].action, 'review-waiting');
    assert.strictEqual(waiting.status.kind, 'attention');
    assert.strictEqual(buildTrayState(base({ waitingConfirm: 1 })).rows[0].text, '1 file waiting to be filed');

    const failed = buildTrayState(base({ queue: stats({ total: 2, failed: 2, lastError: 'File too large '.repeat(20) }) }));
    assert.deepStrictEqual(ids(failed), ['failed']);
    assert.deepStrictEqual(failed.rows[0].actions.map(a => a.action), ['retry-failed', 'show-failed']);
    assert.match(failed.rows[0].detail, /^Last error: File too large/);
    assert.ok(failed.rows[0].detail.length <= 92, 'a long error is shortened');
    assert.strictEqual(failed.attention, true);

    const paused = buildTrayState(base({ queue: stats({ total: 5, pending: 5, queueStatus: 'paused' }) }));
    assert.deepStrictEqual(ids(paused), ['paused']);
    assert.strictEqual(paused.rows[0].actions[0].action, 'resume-queue');
    assert.strictEqual(paused.attention, true);

    // Pending files on an idle queue: nothing will pick them up (#b2725).
    const stalled = buildTrayState(base({ queue: stats({ total: 4, pending: 4, queueStatus: 'idle' }) }));
    assert.deepStrictEqual(ids(stalled), ['stalled']);
    assert.strictEqual(stalled.rows[0].actions[0].action, 'resume-queue');
    assert.strictEqual(stalled.attention, true);
    ok('waiting, failed, paused and stalled each show a row with its own action and need attention');
}

// ─── Busy, not attention ──────────────────────────────────────────
{
    const running = buildTrayState(base({ queue: stats({ total: 10, completed: 3, pending: 6, uploading: 1, queueStatus: 'running' }) }));
    assert.deepStrictEqual(ids(running), ['uploading']);
    assert.strictEqual(running.rows[0].text, 'Uploading 3 of 10');
    assert.strictEqual(running.status.kind, 'busy');
    assert.strictEqual(running.attention, false);

    const throttled = buildTrayState(base({ queue: stats({ total: 120, completed: 14, pending: 106, queueStatus: 'running', resumeAt: NOW + 40000 }) }));
    assert.deepStrictEqual(ids(throttled), ['throttled']);
    assert.strictEqual(throttled.rows[0].detail, 'Quework asked us to slow down. Resuming in 40 s.');
    assert.strictEqual(throttled.rows[0].resumeAt, NOW + 40000);
    assert.strictEqual(throttled.attention, false, 'a 429 wait sorts itself out');

    // A resumeAt in the past is just uploading.
    const over = buildTrayState(base({ queue: stats({ total: 2, pending: 2, queueStatus: 'running', resumeAt: NOW - 1 }) }));
    assert.deepStrictEqual(ids(over), ['uploading']);

    const direct = buildTrayState(base({ directUploads: 1 }));
    assert.strictEqual(direct.status.kind, 'busy');
    ok('a running queue, a 429 wait and a confirm-window upload are busy, not attention');
}

// ─── Signed out and error ─────────────────────────────────────────
{
    const out = buildTrayState(base({ connection: 'disconnected', waitingConfirm: 2, recent: [{ filename: 'a.pdf', uploadedAt: NOW }] }));
    assert.strictEqual(out.status.kind, 'signed-out');
    assert.strictEqual(out.signedIn, false);
    assert.deepStrictEqual(ids(out), [], 'no "waiting" row when nothing can upload them');
    assert.deepStrictEqual(out.recent, [], 'no recent uploads shown signed out');

    const outQueue = buildTrayState(base({ connection: 'disconnected', queue: stats({ total: 5, failed: 1, pending: 3, queueStatus: 'paused' }) }));
    assert.deepStrictEqual(ids(outQueue), [], 'no failed or paused rows either: Retry or Resume would only fail again');
    assert.strictEqual(outQueue.attention, false, 'and no amber dot');
    assert.deepStrictEqual(ids(buildTrayState(base({ queue: stats({ total: 5, failed: 1, pending: 3, queueStatus: 'paused' }) }))), ['failed', 'paused'],
        'signed in, the same queue shows both');

    const err = buildTrayState(base({ connection: 'error' }));
    assert.strictEqual(err.status.kind, 'error');
    ok('signed out hides rows and recent uploads; a connection error says so');
}

// ─── Recent uploads ───────────────────────────────────────────────
{
    const s = buildTrayState(base({
        recent: [
            { filename: 'old.pdf', clientName: 'A', uploadedAt: '2026-12-10T10:00:00Z' },
            { filename: 'new.pdf', clientName: 'B', uploadedAt: NOW - 2 * 60000 },
            { filename: 'mid.pdf', uploadedAt: '2026-12-17T19:00:00Z' },
            { filename: '', uploadedAt: NOW },
            { filename: 'bad-date.pdf', uploadedAt: 'not a date' },
            ...Array.from({ length: 6 }, (_, i) => ({ filename: `x${i}.pdf`, uploadedAt: '2026-01-01T00:00:00Z' })),
        ],
    }));
    assert.deepStrictEqual(s.recent.slice(0, 3).map(r => r.file), ['new.pdf', 'mid.pdf', 'old.pdf']);
    assert.strictEqual(s.recent.length, 5, 'five at most');
    assert.deepStrictEqual(s.recent[0], { file: 'new.pdf', client: 'B', when: '2 min ago' });
    assert.strictEqual(s.recent[1].client, '');
    ok('recent uploads: newest first, five at most, blank and undated entries dropped');
}

// ─── Small helpers ────────────────────────────────────────────────
{
    assert.strictEqual(relativeTime(NOW - 10000, NOW), 'just now');
    assert.strictEqual(relativeTime(NOW - 59 * 60000, NOW), '59 min ago');
    assert.strictEqual(relativeTime(NOW - 3 * 3600000, NOW), '3 h ago');
    assert.strictEqual(relativeTime(NOW - 30 * 3600000, NOW), 'Yesterday');
    assert.strictEqual(relativeTime(Date.parse('2026-12-01T12:00:00Z'), NOW), 'Dec 1');
    assert.strictEqual(resumeText(NOW + 1000, NOW), 'Resuming in 1 s');
    assert.strictEqual(resumeText(NOW + 150000, NOW), 'Resuming in 3 min');
    assert.strictEqual(resumeText(NOW, NOW), 'Resuming now');
    assert.strictEqual(folderName('C:\\Users\\a\\TaxoneWatch\\'), 'TaxoneWatch');
    assert.strictEqual(folderName('/home/a/QueworkWatch'), 'QueworkWatch');
    ok('relative times, resume text and folder names');
}

// ─── The right-click menu ─────────────────────────────────────────
{
    const clicks = [];
    const on = new Proxy({}, { get: (_t, name) => () => clicks.push(name) });
    const labels = t => t.filter(i => i.label).map(i => i.label);

    const s = buildTrayState(base({ waitingConfirm: 1, queue: stats({ total: 3, failed: 1, pending: 2, queueStatus: 'paused' }), update: { downloadedVersion: '1.5.1', checking: false } }));
    const tpl = nativeMenuTemplate(s, on);
    assert.deepStrictEqual(labels(tpl), [
        'Quework Desktop', 'Version 1.5.0', 'Open Quework Desktop', 'Upload files\u2026', 'Open watch folder',
        '1 file waiting to be filed: Review\u2026', '1 upload failed: Show\u2026', 'Upload queue paused: 2 files left: Resume',
        'Settings\u2026', 'Restart to Update (1.5.1)', 'Check for Updates', 'Sign Out', 'Quit Quework Desktop',
    ]);
    assert.strictEqual(tpl[0].enabled, false);
    assert.strictEqual(tpl[1].enabled, false);
    for (const item of tpl) if (item.click) item.click();
    assert.deepStrictEqual(clicks, ['open-flyout', 'upload-files', 'open-folder', 'review-waiting', 'show-failed', 'resume-queue', 'settings', 'restart-update', 'check-updates', 'sign-out', 'quit']);

    const checking = nativeMenuTemplate(buildTrayState(base({ update: { downloadedVersion: null, checking: true } })), on);
    const c = checking.find(i => i.label === 'Checking for Updates...');
    assert.ok(c && c.enabled === false, 'greyed out while checking');

    const noUpdater = nativeMenuTemplate(buildTrayState(base({ update: null, connection: 'disconnected' })), on);
    assert.ok(!labels(noUpdater).some(l => /Update/.test(l)), 'no update items without an updater');
    assert.ok(labels(noUpdater).includes('Sign In'));
    ok('right-click menu: version under the header, one item per row, every click maps to its action');
}

// ─── Tooltip ──────────────────────────────────────────────────────
{
    assert.strictEqual(trayTooltip(buildTrayState(base())), 'Quework Desktop \u2014 Watching for files');
    assert.strictEqual(trayTooltip(buildTrayState(base({ waitingConfirm: 2 }))), 'Quework Desktop \u2014 Needs your attention \u2014 2 files waiting to be filed');
    assert.ok(trayTooltip(buildTrayState(base({ queue: stats({ failed: 1, lastError: 'x'.repeat(400) }) }))).length <= 127);
    ok('tooltip: status and the first row, within Windows\u2019 127 characters');
}

console.log(`\n${passed} passed`);
