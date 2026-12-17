/**
 * Files that landed while the app was closed (Batch DT3): with
 * includeExisting the watcher reports what is already in the folder, marked
 * existing, and says how many once its first scan is done. Without it (the
 * old behaviour, and what main.js asks for when "Move to Uploaded" is off)
 * only new files are reported. Real chokidar on a temp folder.
 *
 * No test framework — run with `node test/watcher-existing.test.js`.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installStubs } = require('./helpers/stubs');

let passed = 0;
function ok(name) { console.log(`  ok  ${name}`); passed++; }
const wait = ms => new Promise(r => setTimeout(r, ms));

function loadWatcher(dir) {
    const stubs = installStubs({});
    try {
        delete require.cache[require.resolve('../src/watcher')];
        const watcher = require('../src/watcher');
        watcher.setWatchPath(dir);
        return watcher;
    } finally {
        stubs.restore();
    }
}

function folder() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-watch-'));
    fs.writeFileSync(path.join(dir, 'left-behind.pdf'), 'x');
    fs.mkdirSync(path.join(dir, 'SMITH, JOHN'));
    fs.writeFileSync(path.join(dir, 'SMITH, JOHN', 'w2.pdf'), 'x');
    fs.mkdirSync(path.join(dir, 'Uploaded'));
    fs.writeFileSync(path.join(dir, 'Uploaded', 'done.pdf'), 'x');
    fs.mkdirSync(path.join(dir, 'Cancelled'));
    fs.writeFileSync(path.join(dir, 'Cancelled', 'nope.pdf'), 'x');
    fs.writeFileSync(path.join(dir, 'notes.exe'), 'x');
    return dir;
}

async function scenario(includeExisting) {
    const dir = folder();
    const watcher = loadWatcher(dir);
    const seen = [];
    let readyCount = null;
    watcher.start((info, meta) => seen.push([path.basename(info.filePath), meta.existing]), {
        includeExisting,
        onReady: n => { readyCount = n; },
    });
    for (let i = 0; i < 40 && readyCount === null; i++) await wait(50);
    fs.writeFileSync(path.join(dir, 'new.pdf'), 'x');
    await wait(2500); // awaitWriteFinish holds a new file for 1.5 s
    watcher.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    return { seen: seen.sort(), readyCount };
}

(async () => {
    {
        const { seen, readyCount } = await scenario(true);
        assert.deepStrictEqual(seen, [['left-behind.pdf', true], ['new.pdf', false], ['w2.pdf', true]]);
        assert.strictEqual(readyCount, 2);
        ok('includeExisting: files already there come marked existing (not Uploaded/, Cancelled/ or other types); new ones do not');
    }
    {
        const { seen, readyCount } = await scenario(false);
        assert.deepStrictEqual(seen, [['new.pdf', false]], 'the counterfactual: only the new file');
        assert.strictEqual(readyCount, 0);
        ok('without it: only new files, as before');
    }
    console.log(`\n${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
