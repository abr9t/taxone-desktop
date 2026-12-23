/**
 * Where the pickers open (src/dialog-folders.js), and that every dialog in
 * the app names a starting folder.
 *
 * No test framework — run with `node test/dialog-folders.test.js`.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installStubs } = require('./helpers/stubs');

const { store, restore } = installStubs();
const { lastFolder, rememberFolder, savePath } = require('../src/dialog-folders');
restore();

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-folders-'));
    try {
        assert.strictEqual(await lastFolder('upload'), undefined);
        assert.strictEqual(await savePath('export', 'q.xlsx'), 'q.xlsx');

        rememberFolder('upload', dir);
        assert.strictEqual(await lastFolder('upload'), dir);
        assert.strictEqual(await lastFolder('export'), undefined, 'each picker keeps its own folder');

        rememberFolder('export', dir);
        assert.strictEqual(await savePath('export', 'q.xlsx'), path.join(dir, 'q.xlsx'));

        store.set('lastUploadFolder', path.join(dir, 'gone'));
        assert.strictEqual(await lastFolder('upload'), undefined, 'a deleted folder is not offered');
        store.set('lastUploadFolder', 7);
        assert.strictEqual(await lastFolder('upload'), undefined);
        console.log('  ok  each picker reopens in its own last folder, if it still exists');

        // A network folder that never answers must not hold the picker up.
        store.set('lastUploadFolder', dir);
        const started = Date.now();
        assert.strictEqual(await lastFolder('upload', () => new Promise(() => {})), undefined);
        assert.ok(Date.now() - started < 5000);
        console.log('  ok  a folder that does not answer is skipped');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const src = path.join(__dirname, '..', 'src');
    let dialogs = 0;
    for (const file of fs.readdirSync(src).filter(f => f.endsWith('.js'))) {
        const code = fs.readFileSync(path.join(src, file), 'utf8');
        for (const match of code.matchAll(/dialog\.show(?:Open|Save)Dialog\([\s\S]*?\}\);/g)) {
            dialogs++;
            assert.ok(/defaultPath:/.test(match[0]), `${file}: a dialog without defaultPath opens in Downloads`);
        }
    }
    assert.strictEqual(dialogs, 3);
    console.log('  ok  every file and folder dialog names where it starts');

    // Both helpers are async: a dialog given a promise does not open.
    const ipc = fs.readFileSync(path.join(src, 'migration-ipc.js'), 'utf8');
    const calls = [...ipc.matchAll(/(await )?\b(?:lastFolder|savePath)\(/g)];
    assert.strictEqual(calls.length, 2);
    assert.ok(calls.every(call => call[1]), 'await lastFolder() and savePath()');
    console.log('  ok  the dialogs wait for the remembered folder');
}

// Red until main() finishes: Node exits 0 when a promise it awaits never settles.
process.exitCode = 1;
main().then(() => {
    process.exitCode = 0;
}, err => {
    console.error(err);
    process.exit(1);
});
