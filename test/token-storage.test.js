/**
 * Standalone test for where src/auth.js keeps the token: the keychain, else
 * encrypted in the settings file, else memory — and moving the copy versions
 * before 1.6.0 left in the settings file.
 *
 * No test framework — run with `node test/token-storage.test.js`.
 */
const assert = require('assert');
const path = require('path');
const { installStubs, fakeSafeStorage } = require('./helpers/stubs');

const KEY = 'TaxOneDesktop/api-token';
const safe = fakeSafeStorage();
const stubs = installStubs({ keytar: true, safeStorage: safe.module });
const keytar = require('keytar');
const working = { ...keytar };

const locked = async () => { throw new Error('keychain locked'); };
const onDisk = text => JSON.stringify([...stubs.store]).includes(text);

// A new process: module state (the in-memory token) is gone, both stores stay.
function restart() {
    delete require.cache[path.join(__dirname, '..', 'src', 'auth.js')];
    return require('../src/auth');
}
function fresh({ legacy, keychain } = {}) {
    stubs.store.clear();
    stubs.keychain.clear();
    stubs.logs.length = 0;
    Object.assign(keytar, working);
    safe.control.available = true;
    if (legacy) stubs.store.set('_token', legacy);
    if (keychain) stubs.keychain.set(KEY, keychain);
    return restart();
}

let passed = 0;
function ok(name) {
    assert.ok(!stubs.logs.some(l => /secret/.test(l)), `${name}: a token was logged`);
    console.log(`  ok  ${name}`);
    passed++;
}

async function main() {
    // ─── Saving ────────────────────────────────────────────────────
    {
        const auth = fresh({ legacy: 'secret-old' });
        assert.deepStrictEqual(await auth.saveToken('secret-new'), { remembered: true });
        assert.strictEqual(stubs.keychain.get(KEY), 'secret-new');
        assert.strictEqual(stubs.store.has('_token'), false);
        assert.ok(!onDisk('secret'), 'no token in the settings file');
        assert.strictEqual(await restart().getToken(), 'secret-new');
        ok('saved in the keychain, and nowhere in the settings file');
    }
    for (const [name, breakIt] of [
        ['throws', () => { keytar.setPassword = locked; }],
        ['silently keeps nothing', () => { keytar.setPassword = async () => {}; }],
    ]) {
        let auth = fresh({ keychain: 'secret-old' });
        breakIt();
        assert.deepStrictEqual(await auth.saveToken('secret-new'), { remembered: true });
        assert.ok(!onDisk('secret'), 'not in the settings file as text');
        assert.ok(stubs.store.has('_tokenEncrypted'));
        assert.strictEqual(await auth.getToken(), 'secret-new', 'never the older keychain token');
        Object.assign(keytar, working);
        auth = restart();
        assert.strictEqual(await auth.getToken(), 'secret-new', 'also after a restart, with the keychain back');

        await auth.saveToken('secret-3');
        assert.strictEqual(stubs.store.has('_tokenEncrypted'), false, 'a later keychain save removes the encrypted copy');
        assert.strictEqual(await restart().getToken(), 'secret-3');
        ok(`keychain save ${name}: encrypted in the settings file instead`);
    }
    {
        const auth = fresh({ keychain: 'secret-old' });
        keytar.setPassword = locked;
        await auth.saveToken('secret-1');
        safe.control.available = false;
        assert.deepStrictEqual(await auth.saveToken('secret-2'), { remembered: false });
        assert.ok(!onDisk('secret'));
        assert.strictEqual(stubs.store.has('_tokenEncrypted'), false, 'the older encrypted copy is gone');
        assert.strictEqual(await auth.getToken(), 'secret-2', 'works for this run');
        assert.strictEqual(await restart().getToken(), null, 'and is gone after a restart');
        ok('no keychain and no encryption: memory only, and says so');
    }

    // ─── Moving the old copy ───────────────────────────────────────
    for (const [name, keychain] of [['empty', undefined], ['the same', 'secret-tok'], ['an older one', 'secret-old']]) {
        const auth = fresh({ legacy: 'secret-tok', keychain });
        assert.deepStrictEqual(await auth.migrateStoredToken(), { remembered: true });
        assert.strictEqual(stubs.keychain.get(KEY), 'secret-tok');
        assert.strictEqual(stubs.store.has('_token'), false);
        assert.strictEqual(await restart().getToken(), 'secret-tok');
        ok(`old copy, keychain holding ${name}: moved to the keychain`);
    }
    {
        const auth = fresh({ legacy: 'secret-tok', keychain: 'secret-revoked' });
        stubs.store.set('_keychainTokenRevoked', true);
        await auth.migrateStoredToken();
        assert.strictEqual(await restart().getToken(), 'secret-tok');
        assert.strictEqual(stubs.store.has('_keychainTokenRevoked'), false);
        ok('old copy, keychain token revoked: replaced, and the keychain is used again');
    }
    {
        const auth = fresh({ legacy: 'secret-tok', keychain: 'secret-old' });
        keytar.setPassword = locked;
        await auth.migrateStoredToken();
        assert.ok(!onDisk('secret'));
        assert.strictEqual(await restart().getToken(), 'secret-tok');
        ok('old copy, keychain failing: moved to the encrypted copy');
    }
    {
        const auth = fresh({ legacy: 'secret-tok' });
        keytar.setPassword = locked;
        safe.control.available = false;
        assert.deepStrictEqual(await auth.migrateStoredToken(), { remembered: false });
        assert.ok(!onDisk('secret'));
        assert.strictEqual(await auth.getToken(), 'secret-tok');
        ok('old copy, nowhere safe: kept for this run only');
    }
    {
        // The settings file cannot be written: nothing is lost, and the next
        // launch finishes the job.
        const auth = fresh({ legacy: 'secret-tok', keychain: 'secret-old' });
        const realDelete = stubs.store.delete;
        stubs.store.delete = () => { throw new Error('EPERM: settings file locked'); };
        try {
            assert.deepStrictEqual(await auth.migrateStoredToken(), { remembered: true });
            assert.strictEqual(await auth.getToken(), 'secret-tok');
        } finally {
            stubs.store.delete = realDelete;
        }
        const next = restart();
        await next.migrateStoredToken();
        assert.strictEqual(stubs.store.has('_token'), false);
        assert.strictEqual(await next.getToken(), 'secret-tok');
        ok('settings file locked while moving: still signed in, finished at the next launch');
    }
    {
        const auth = fresh({ keychain: 'secret-tok' });
        assert.deepStrictEqual(await auth.migrateStoredToken(), { remembered: true });
        assert.strictEqual(stubs.store.size, 0, 'nothing written');
        assert.strictEqual(await auth.getToken(), 'secret-tok');
        ok('nothing to move: nothing changes');
    }

    {
        // Interrupted between the keychain and the settings file: the new
        // token is not used, so it cannot meet the old server.
        const auth = fresh({ keychain: 'secret-old' });
        const realDelete = stubs.store.delete;
        stubs.store.delete = () => { throw new Error('EPERM: settings file locked'); };
        try {
            await assert.rejects(auth.saveToken('secret-new'), /EPERM/);
        } finally {
            stubs.store.delete = realDelete;
        }
        assert.strictEqual(stubs.keychain.get(KEY), 'secret-new', 'precondition: the keychain was written');
        assert.strictEqual(await auth.getToken(), null);
        assert.strictEqual(await restart().getToken(), null);

        const again = fresh({ keychain: 'secret-old' });
        const realSet = stubs.store.set;
        stubs.store.set = () => { throw new Error('EPERM: settings file locked'); };
        try {
            await assert.rejects(again.saveToken('secret-new'), /EPERM/);
        } finally {
            stubs.store.set = realSet;
        }
        assert.strictEqual(await again.getToken(), 'secret-old', 'locked from the start: nothing changed');
        ok('settings file locked while saving: the old sign-in or none, never the new token on its own');
    }

    // ─── Clearing and reading ──────────────────────────────────────
    {
        const auth = fresh();
        keytar.setPassword = locked;
        await auth.saveToken('secret-1');
        await auth.clearToken();
        assert.strictEqual(await auth.getToken(), null);
        assert.strictEqual(stubs.store.has('_tokenEncrypted'), false);
        safe.control.available = false;
        await auth.saveToken('secret-2');
        await auth.clearToken();
        assert.strictEqual(await auth.getToken(), null);
        ok('clearToken() removes the encrypted copy and the one in memory');
    }
    {
        const auth = fresh({ keychain: 'secret-tok' });
        let reads = 0;
        keytar.getPassword = async (...args) => {
            if (++reads === 1) throw new Error('busy');
            return working.getPassword(...args);
        };
        assert.strictEqual(await auth.getToken(), 'secret-tok');
        assert.strictEqual(reads, 2);
        ok('a keychain read that fails once is tried again');
    }
    {
        const auth = fresh();
        stubs.store.set('_tokenEncrypted', Buffer.from('garbage').toString('base64'));
        assert.strictEqual(await auth.getToken(), null);
        assert.strictEqual(auth.savedSignInUnreadable(), true);
        safe.control.available = false;
        await auth.getToken();
        assert.strictEqual(auth.savedSignInUnreadable(), true, 'also with encryption unavailable');
        assert.strictEqual(await fresh().getToken(), null);
        assert.strictEqual(require('../src/auth').savedSignInUnreadable(), false, 'nothing stored is not unreadable');
        ok('an encrypted copy that cannot be decrypted counts as signed out');
    }
    {
        // A run in which keytar does not load: an earlier run's keychain
        // token must not come back after a sign-out.
        fresh({ keychain: 'secret-old' });
        const Module = require('module');
        const load = Module._load;
        Module._load = function (request, ...rest) {
            if (request === 'keytar') throw new Error('keytar did not load');
            return load.call(this, request, ...rest);
        };
        try {
            await restart().clearToken();
        } finally {
            Module._load = load;
        }
        assert.strictEqual(await restart().getToken(), null);
        ok('a sign-out without keytar: the keychain token is not used later');
    }
}

// Red until main() finishes: Node exits 0 when a promise it awaits never settles.
process.exitCode = 1;
main().then(() => {
    process.exitCode = 0;
    stubs.restore();
    console.log('');
    console.log(`${passed} passed`);
}).catch(err => {
    console.error(err);
    process.exit(1);
});
