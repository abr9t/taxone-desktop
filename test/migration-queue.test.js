/**
 * Standalone test for the upload slots and the saved status of the real
 * MigrationQueue (src/migration.js), with electron-store stubbed.
 *
 * No test framework — run with `node test/migration-queue.test.js`.
 *
 * activeUploads is what restartBlockers() reads as "an upload is about to
 * start or retry", and with concurrency 1 a slot that is never given back
 * stalls the queue. Every path through _uploadFile() must give it back once,
 * including when an onFileUpdate callback throws.
 */
const assert = require('assert');
const { installStubs } = require('./helpers/stubs');
const { restartBlockers } = require('../src/update-policy');

let passed = 0;
function ok(name) {
    console.log(`  ok  ${name}`);
    passed++;
}

const wait = ms => new Promise(r => setTimeout(r, ms));
const entry = (id, status = 'pending') => ({ id, status, absolutePath: __filename, filename: `${id}.txt`, clientId: 0, retries: 0 });

function makeQueue({ files = [], status, uploadFn, onFileUpdate, onComplete } = {}) {
    const stubs = installStubs({});
    try {
        delete require.cache[require.resolve('../src/migration')];
        const { MigrationQueue } = require('../src/migration');
        if (status) stubs.store.set('status', status);
        stubs.store.set('files', files);
        const q = new MigrationQueue({ uploadFn, onFileUpdate, onComplete, concurrency: 1 });
        return { q, store: stubs.store };
    } finally {
        stubs.restore();
    }
}

async function main() {
    // Control: nothing throws. Both files upload one after the other and the
    // slot comes back.
    {
        const uploads = [];
        const done = [];
        const { q } = makeQueue({
            files: [entry('a'), entry('b')],
            uploadFn: async f => { uploads.push(f.filename); return { document_id: 1 }; },
            onComplete: s => done.push(s),
        });
        q.start();
        await wait(1800);
        assert.deepStrictEqual(uploads, ['a.txt', 'b.txt']);
        assert.strictEqual(q.activeUploads, 0);
        assert.strictEqual(q.status, 'idle');
        assert.deepStrictEqual(done, [{ completed: 2, skipped: 0, failed: 0 }]);
        ok('control: two files upload with concurrency 1 and the slot is given back');
    }

    // A callback that throws on every update: marking the file uploading
    // throws before the upload starts. The slot must still come back, the
    // next file must still be tried, and no file may be left "uploading".
    {
        const tried = [];
        const { q } = makeQueue({
            files: [entry('a'), entry('b')],
            uploadFn: async f => { tried.push(f.filename); return {}; },
            onFileUpdate: () => { throw new Error('window gone'); },
        });
        q.start();
        await wait(1800);
        assert.strictEqual(q.activeUploads, 0, 'the slot is given back');
        assert.deepStrictEqual(q.files.map(f => f.status), ['failed', 'failed'], 'both files were tried and failed, neither stuck');
        assert.match(q.files[0].error, /Upload interrupted: window gone/);
        assert.deepStrictEqual(tried, [], 'nothing was sent: the throw came before the upload');
        assert.deepStrictEqual(restartBlockers({ queue: q }), [], 'Restart to Update is not refused for good');
        ok('a callback that throws while marking a file uploading frees the slot and fails the file');
    }

    // A callback that throws on the retry update (inside the upload's own
    // catch). The back-off timer is never set, so the finally gives the slot
    // back and the file, already put back to pending, is tried again.
    {
        let calls = 0;
        const { q } = makeQueue({
            files: [entry('a')],
            uploadFn: async () => {
                calls++;
                if (calls === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
                return { document_id: 7 };
            },
            onFileUpdate: f => { if (f.status === 'pending' && f.retries === 1) throw new Error('renderer gone'); },
        });
        q.start();
        await wait(2000);
        assert.strictEqual(calls, 2, 'tried again after the throwing retry update');
        assert.strictEqual(q.files[0].status, 'completed');
        assert.strictEqual(q.activeUploads, 0, 'the slot is given back');
        assert.strictEqual(q.status, 'idle');
        ok('a callback that throws on the retry update frees the slot; the file is tried again and uploads');
    }

    // The back-off still holds the slot until it ends (restartBlockers reads
    // it as "about to retry"), then gives it back once.
    {
        let calls = 0;
        const { q } = makeQueue({
            files: [entry('a')],
            uploadFn: async () => {
                calls++;
                if (calls === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
                return { document_id: 7 };
            },
        });
        q.start();
        await wait(800);
        assert.strictEqual(q.files[0].status, 'pending');
        assert.strictEqual(q.activeUploads, 1, 'held through the 2 s back-off');
        assert.deepStrictEqual(restartBlockers({ queue: q }),
            ['an upload is about to start or retry', '1 file(s) waiting in the upload queue']);
        await wait(3200); // back-off ends at ~2.5 s, then the 500 ms throttle
        assert.strictEqual(calls, 2);
        assert.strictEqual(q.files[0].status, 'completed');
        assert.strictEqual(q.activeUploads, 0, 'given back once, not twice');
        ok('a retry holds the slot through the back-off and gives it back once');
    }

    // ─── The saved status at construction ──────────────────────────

    {
        const { q, store } = makeQueue({ status: 'running', files: [entry('a', 'completed')], uploadFn: async () => ({}) });
        assert.strictEqual(q.status, 'idle', "a saved 'running' loads as idle");
        assert.strictEqual(store.get('status'), 'idle', 'and is saved as idle');
        ok("a saved 'running' (quit or crash mid-run) is reset to idle at construction");
    }

    {
        const { q, store } = makeQueue({ status: 'paused', files: [entry('a')], uploadFn: async () => ({}) });
        assert.strictEqual(q.status, 'paused');
        assert.strictEqual(store.get('status'), 'paused');
        ok("a saved 'paused' is kept at construction");
    }
}

main().then(() => {
    console.log('');
    console.log(`${passed} passed`);
    process.exit(0);
}).catch(err => {
    console.error(err);
    process.exit(1);
});
