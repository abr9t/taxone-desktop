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
    // moveToUploaded() files next to the file, so client folders get their own.
    fs.mkdirSync(path.join(dir, 'SMITH, JOHN', 'Uploaded'));
    fs.writeFileSync(path.join(dir, 'SMITH, JOHN', 'Uploaded', 'w2-2024.pdf'), 'x');
    fs.mkdirSync(path.join(dir, 'Uploaded'));
    fs.writeFileSync(path.join(dir, 'Uploaded', 'done.pdf'), 'x');
    fs.mkdirSync(path.join(dir, 'Cancelled'));
    fs.writeFileSync(path.join(dir, 'Cancelled', 'nope.pdf'), 'x');
    fs.writeFileSync(path.join(dir, 'notes.exe'), 'x');
    return dir;
}

async function scenario(includeExisting, offerExisting = () => true) {
    const dir = folder();
    const watcher = loadWatcher(dir);
    const seen = [];
    let readyCount = null;
    const statsSeen = [];
    watcher.start((info, meta) => seen.push([path.basename(info.filePath), meta.existing]), {
        includeExisting,
        offerExisting: (fp, stats) => { statsSeen.push(stats); return offerExisting(fp, stats); },
        onReady: n => { readyCount = n; },
    });
    for (let i = 0; i < 40 && readyCount === null; i++) await wait(50);
    fs.writeFileSync(path.join(dir, 'new.pdf'), 'x');
    await wait(2500); // awaitWriteFinish holds a new file for 1.5 s
    watcher.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    return { seen: seen.sort(), readyCount, statsSeen };
}

(async () => {
    {
        const { seen, readyCount, statsSeen } = await scenario(true);
        assert.deepStrictEqual(seen, [['left-behind.pdf', true], ['new.pdf', false], ['w2.pdf', true]]);
        assert.strictEqual(readyCount, 2);
        assert.ok(statsSeen.length === 2 && statsSeen.every(st => st && Number.isFinite(st.mtimeMs)), 'the filter gets each file\'s times');
        ok('includeExisting: files already there come marked existing (not Uploaded/, Cancelled/ or other types); new ones do not');
    }
    {
        const { seen, readyCount } = await scenario(false);
        assert.deepStrictEqual(seen, [['new.pdf', false]], 'the counterfactual: only the new file');
        assert.strictEqual(readyCount, 0);
        ok('without it: only new files, as before');
    }
    {
        const { seen, readyCount } = await scenario(true, fp => path.basename(fp) === 'w2.pdf');
        assert.deepStrictEqual(seen, [['new.pdf', false], ['w2.pdf', true]], 'only what offerExisting accepts; new files always');
        assert.strictEqual(readyCount, 1, 'the count is of files reported');
        ok('offerExisting decides which existing files are reported');
    }
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-watch-'));
        const watcher = loadWatcher(dir);
        const { arrivedWhileClosed } = watcher;
        const snap = { seenAt: 10_000, leftWaiting: ['C:/w/left.pdf'] };
        assert.strictEqual(arrivedWhileClosed('C:/w/new.pdf', { birthtimeMs: 12_000, mtimeMs: 12_000 }, snap), true, 'arrived after seen');
        assert.strictEqual(arrivedWhileClosed('C:/w/old.pdf', { birthtimeMs: 5_000, mtimeMs: 5_000 }, snap), false, 'skipped or old: before seen');
        assert.strictEqual(arrivedWhileClosed('C:/w/copy.pdf', { birthtimeMs: 12_000, mtimeMs: 1_000 }, snap), true, 'a copy: new creation time, old modified time');
        assert.strictEqual(arrivedWhileClosed('C:/w/moved.pdf', { birthtimeMs: 1_000, mtimeMs: 1_000, ctimeMs: 12_000 }, snap), true,
            'a move keeps both times but changes ctime');
        assert.strictEqual(arrivedWhileClosed('C:/w/old.pdf', { birthtimeMs: 1_000, mtimeMs: 1_000, ctimeMs: 2_000 }, snap), false,
            'nothing after seen: not offered');
        assert.strictEqual(arrivedWhileClosed('C:/w/left.pdf', { birthtimeMs: 1_000, mtimeMs: 1_000 }, snap), true, 'still waiting at quit');
        assert.strictEqual(arrivedWhileClosed('C:/w/new.pdf', { birthtimeMs: 12_000, mtimeMs: 12_000 }, { seenAt: null, leftWaiting: [] }), false,
            'a folder never watched before offers nothing');
        assert.strictEqual(arrivedWhileClosed('C:/w/new.pdf', undefined, snap), false, 'no times, no offer');

        // The snapshot belongs to its watch path.
        watcher.saveWatchSnapshot(['C:/w/left.pdf'], 42);
        assert.deepStrictEqual(watcher.loadWatchSnapshot(), { seenAt: 42, leftWaiting: ['C:/w/left.pdf'] });
        watcher.setWatchPath(path.join(dir, 'elsewhere'));
        assert.deepStrictEqual(watcher.loadWatchSnapshot(), { seenAt: null, leftWaiting: [] }, 'another folder has no snapshot');
        fs.rmSync(dir, { recursive: true, force: true });
        ok('arrivedWhileClosed: after "seen" (later of created and modified) or left waiting; nothing for a new folder');
    }
    console.log(`\n${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
