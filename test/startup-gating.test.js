/**
 * Loads the real src/main.js against a fake Electron and checks what runs
 * at launch when the stored host is rejected.
 *
 * No test framework — run with `node test/startup-gating.test.js`.
 *
 * When enforcePersistedServerUrl() rejects the stored host, nothing may send
 * a request or start an upload until a valid host is stored again:
 *   - uploader.configure        -> no API client is built
 *   - initMigrationQueue        -> no MigrationQueue, so no autoResume
 *   - the 30s reconnect loop    -> never registered (it lives in initMigrationQueue)
 *   - the watcher               -> never started, so nothing is enqueued
 *   - IPC (search, folders, upload) -> answered without a request
 * Automatic updates are the exception, on purpose: they go to GitHub, never
 * to the stored host, and must start for a signed-out install too — that is
 * the install a fixed release may be for.
 * A valid-host launch is run through the same harness as the control, so
 * every "did not happen" above is shown to be observable.
 *
 * The last section uses the same harness for the update items in the tray:
 * "Restart to Update" must refuse while main.js's own state says work is in
 * flight (queue, unconfirmed watched files, confirm-window uploads).
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const path = require('path');
const { installStubs, recordingAxios, fakeSafeStorage } = require('./helpers/stubs');

const SRC = path.join(__dirname, '..', 'src');
const NEW = 'https://caputa.quework.app';

// What the harness can see.
let seen;
function freshSeen() {
    return {
        windows: [], queues: 0, autoResumes: 0, watchStarts: 0, intervals: [], notifications: [], updateChecks: 0,
        menu: null, dialogs: [], installs: [], onFile: null, protocols: [], errorBoxes: [],
        order: [], quits: 0, tray: null, loginItemWrites: [], watchOpts: null, snapshots: [], opened: [],
    };
}

let dialogResponse = 0; // the button index every dialog answers with
const safe = fakeSafeStorage();
let launchWithEncryption = true;

// ─── Fake Electron ────────────────────────────────────────────────
let readyResolve;
let handlers;
let appListeners;
const electron = {
    app: {
        isPackaged: true,
        getPath: n => (n === 'appData' ? 'C:/fake/AppData/Roaming' : 'C:/fake/AppData/Roaming/TaxOne Desktop'),
        setPath() {}, setAsDefaultProtocolClient: (...args) => { seen.protocols.push(args); return true; },
        requestSingleInstanceLock: () => true,
        quit() { seen.quits++; }, on: (ev, fn) => { appListeners[ev] = fn; }, setName() {}, setAppUserModelId() {},
        whenReady: () => new Promise(r => { readyResolve = r; }),
        setLoginItemSettings(o) { seen.loginItemWrites.push(o); },
        getLoginItemSettings: () => ({ openAtLogin: true, launchItems: [{ name: 'com.taxone.desktop', enabled: false }] }),
        getVersion: () => '1.2.0',
    },
    BrowserWindow: class {
        constructor(opts) {
            this.opts = opts; this.visible = false; this.sent = [];
            this.webContents = { on() {}, send: (ch, p) => this.sent.push([ch, p]), setWindowOpenHandler() {} };
            seen.windows.push(this);
        }
        loadFile(f) { this.file = path.basename(f); }
        on(ev, fn) { (this.listeners = this.listeners || {})[ev] = fn; } setMenuBarVisibility() {} focus() {}
        close() { if (this.listeners && this.listeners.closed) this.listeners.closed(); }
        setBounds(b) { this.bounds = b; } show() { this.visible = true; } hide() { this.visible = false; }
        isVisible() { return this.visible; }
        isDestroyed() { return false; }
        static getFocusedWindow() { return null; }
    },
    Tray: class {
        constructor() { seen.order.push('tray'); seen.tray = this; this.events = {}; }
        setToolTip(t) { this.tooltip = t; } setImage() {} on(ev, fn) { this.events[ev] = fn; } popUpContextMenu() {}
        getBounds() { return { x: 1700, y: 1040, width: 24, height: 24 }; }
    },
    screen: {
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1032 } }),
    },
    nativeTheme: { shouldUseDarkColors: false, on() {} },
    Menu: { buildFromTemplate: t => { seen.menu = t; return t; } },
    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: (ch, fn) => { handlers[`on:${ch}`] = fn; } },
    nativeImage: { createFromPath: () => ({}), createEmpty: () => ({}) },
    dialog: {
        showMessageBox: async o => { seen.dialogs.push(o); return { response: dialogResponse }; },
        showErrorBox: (title, body) => { seen.errorBoxes.push(body); }, showOpenDialog: async () => ({ canceled: true }),
    },
    shell: { openExternal: (url) => { seen.opened.push(url); }, openPath() {} },
    safeStorage: safe.module,
    Notification: class { constructor(o) { seen.notifications.push(o); } show() {} },
};

// ─── Stand-ins for the modules that would touch disk, registry or chokidar
const watcherStub = {
    migrateLegacyWatchPath: () => false,
    getWatchPath: () => 'C:/fake/QueworkWatch',
    start: (cb, opts) => { seen.watchStarts++; seen.onFile = cb; seen.watchOpts = opts || null; },
    stop() {}, getMoveAfterUpload: () => moveAfterUpload,
    setWatchPath() {}, setMoveAfterUpload() {}, moveToUploaded() {}, moveToCancelled() {},
    saveWatchSnapshot: paths => { seen.snapshots.push(paths); },
    loadWatchSnapshot: () => ({ seenAt: 1000, leftWaiting: [] }),
    arrivedWhileClosed: () => true,
};
let queueStats = {};
let moveAfterUpload = false;
class FakeMigrationQueue {
    constructor() { seen.queues++; this.files = []; this.activeUploads = 0; }
    autoResume() { seen.autoResumes++; }
    getStats() { return { failed: 0, pending: 0, uploading: 0, queueStatus: 'idle', ...queueStats }; }
    flushSave() {}
}

// electron-updater's autoUpdater, recording instead of reaching GitHub. A
// fresh one per launch, so one launch's listeners never see the next's events.
let autoUpdater;
let updaterLoadError = null;
function freshAutoUpdater() {
    const u = new EventEmitter();
    u.checkForUpdates = async () => { seen.updateChecks++; return null; };
    u.quitAndInstall = (...args) => { seen.installs.push(args); };
    return u;
}

const realAutoLaunch = require('../src/auto-launch');
const rec = recordingAxios();
const stubs = installStubs({
    keytar: true,
    axios: rec.module,
    electron,
    modules: {
        './watcher': watcherStub,
        './migration': { MigrationQueue: FakeMigrationQueue, MAX_FILE_SIZE: 100 * 1024 * 1024 },
        // The real state helpers (pure); only the registry write is stubbed.
        './auto-launch': { ...realAutoLaunch, reconcileAutoLaunch() {} },
        'electron-updater': {
            get autoUpdater() {
                seen.order.push('updaterLoaded');
                if (updaterLoadError) throw updaterLoadError;
                return autoUpdater;
            },
        },
    },
});

// Store reads and the lastLaunchedVersion write go into seen.order, so the
// launch sequence can be checked: startUpdates() records the version first
// thing, and resolveStartup() starts with a read of serverUrl.
const mapHas = stubs.store.has;
stubs.store.has = function (key) {
    if (seen) seen.order.push(`read:${key}`);
    return mapHas.call(this, key);
};
const mapSet = stubs.store.set;
stubs.store.set = function (key, val) {
    if (seen && key === 'lastLaunchedVersion') seen.order.push('startUpdates');
    return mapSet.call(this, key, val);
};

// tray < startUpdates < host check < electron-updater loaded. The host check
// is the first serverUrl read after the tray exists (the migrations before it
// read serverUrl too).
function assertLaunchOrder(when) {
    const o = seen.order;
    const tray = o.indexOf('tray');
    const start = o.indexOf('startUpdates');
    const hostCheck = o.indexOf('read:serverUrl', tray);
    const loaded = o.indexOf('updaterLoaded');
    for (const [name, i] of [['tray', tray], ['startUpdates', start], ['host check', hostCheck], ['electron-updater load', loaded]]) {
        assert.ok(i !== -1, `${when}: no ${name} in ${JSON.stringify(o)}`);
    }
    assert.ok(tray < start, `${when}: startUpdates ran before the tray existed`);
    assert.ok(start < hostCheck, `${when}: startUpdates ran after the host check started`);
    assert.ok(hostCheck < loaded, `${when}: electron-updater was loaded before the host check started`);
}

const realSetInterval = global.setInterval;
global.setInterval = (fn, ms) => { seen.intervals.push(ms); return { unref() {} }; };

const tick = () => new Promise(r => setTimeout(r, 50));

const RECONNECT_MS = 30000;
const { CHECK_INTERVAL_MS } = require('../src/updater');
const reconnectLoops = () => seen.intervals.filter(ms => ms === RECONNECT_MS).length;
function assertUpdatesStarted(when) {
    assert.ok(seen.intervals.includes(CHECK_INTERVAL_MS), `${when}: the periodic update check is scheduled`);
    assert.ok(stubs.logs.some(l => l.includes('[updater] Started for 1.2.0')), `${when}: updates started`);
    assert.ok(!stubs.logs.some(l => l.includes('[updater] Not started')), `${when}: no updater failure logged`);
    // A fresh store is a first launch of this version: nothing checks early.
    assert.strictEqual(seen.updateChecks, 0, `${when}: no check at launch`);
}

async function launch({ serverUrl, token, move = false, gate = null }) {
    for (const key of Object.keys(require.cache)) {
        if (key.startsWith(SRC)) delete require.cache[key];
    }
    stubs.store.clear();
    stubs.keychain.clear();
    stubs.logs.length = 0;
    rec.calls.length = 0;
    seen = freshSeen();
    autoUpdater = freshAutoUpdater();
    queueStats = {};
    moveAfterUpload = move;
    rec.control.gate = gate;
    dialogResponse = 0;
    safe.control.available = launchWithEncryption;
    handlers = {};
    appListeners = {};
    if (serverUrl) stubs.store.set('serverUrl', serverUrl);
    if (token) {
        stubs.store.set('_token', token);
        stubs.keychain.set('TaxOneDesktop/api-token', token);
    }

    require(path.join(SRC, 'main.js'));
    readyResolve();
    await tick();
}

let passed = 0;
function ok(name) {
    console.log(`  ok  ${name}`);
    passed++;
}

async function main() {
    // ─── Control: a valid host starts everything ───────────────────
    await launch({ serverUrl: NEW, token: 'tok' });
    assert.deepStrictEqual(seen.windows.map(w => w.file), ['migration.html']);
    assert.strictEqual(seen.queues, 1);
    assert.strictEqual(seen.autoResumes, 1);
    assert.strictEqual(seen.watchStarts, 1);
    assert.strictEqual(reconnectLoops(), 1);
    assertUpdatesStarted('valid host');
    assertLaunchOrder('valid host');
    assert.ok(rec.calls.some(c => c.baseURL === NEW), 'the token check went to the stored host');
    assert.strictEqual(await handlers['auth:get-startup-notice'](), null);
    ok('control: a valid host configures the client, starts the watcher, the queue and the 30s loop');
    ok('launch order: tray, then startUpdates, then the host check, and only then electron-updater is loaded');

    // ─── Deep links: quework-desktop:// and the taxone-desktop:// alias ──
    {
        assert.deepStrictEqual(seen.protocols.map(a => a[0]), ['quework-desktop', 'taxone-desktop'],
            'both schemes are registered at launch, the current name first');
        ok('launch registers quework-desktop:// and keeps taxone-desktop:// registered');

        const KEY = 'TaxOneDesktop/api-token';
        const OTHER = 'https://otherfirm.quework.app';
        const follow = async (link) => {
            appListeners['second-instance']({}, ['Quework Desktop.exe', '--flag', link]);
            await tick();
        };
        const startBrowserSignIn = async (serverUrl = NEW) => {
            const r = await handlers['auth:open-browser-sign-in']({}, serverUrl);
            assert.deepStrictEqual(r, { success: true });
            return new URL(seen.opened[seen.opened.length - 1]).searchParams.get('state');
        };
        const authLink = (scheme, { token = 'deep-tok', url = NEW, state, firm = 'Caputa CPA' } = {}) => {
            const q = new URLSearchParams({ token, url, ...(state ? { state } : {}), firm });
            return `${scheme}://auth?${q}`;
        };

        // A browser sign-in hands the token back in either scheme, and in any
        // letter case Windows passes it through in.
        for (const scheme of ['quework-desktop', 'taxone-desktop', 'Quework-Desktop']) {
            await launch({});
            const state = await startBrowserSignIn('https://Caputa.quework.app/');
            assert.match(state, /^[A-Za-z0-9_-]{43}$/);
            assert.ok(seen.opened[0].startsWith(`${NEW}/desktop/authorize?state=`), seen.opened[0]);
            dialogResponse = 1;
            await follow(authLink(scheme, { state }));
            assert.match(seen.dialogs[0].message, /Caputa CPA/, `${scheme}: asks, naming the firm`);
            assert.match(seen.dialogs[0].detail, /caputa\.quework\.app/, `${scheme}: and its address`);
            assert.strictEqual(stubs.keychain.get(KEY), 'deep-tok', `${scheme}: token saved`);
            assert.strictEqual(stubs.store.has('_token'), false, `${scheme}: no unencrypted copy`);
            assert.strictEqual(stubs.store.get('serverUrl'), NEW, `${scheme}: host saved`);
            assert.ok(seen.windows.some(w => w.file === 'migration.html'), `${scheme}: File Upload opens`);
            assert.ok(seen.notifications.some(n => n.body === 'Successfully signed in.'), `${scheme}: notified`);
            assert.ok(!stubs.logs.some(l => l.includes(state) || l.includes('deep-tok')), `${scheme}: neither code nor token is logged`);
            ok(`${scheme}://auth finishes the sign-in the app started`);

            // The code works once.
            await follow(authLink(scheme, { state, token: 'again-tok' }));
            assert.strictEqual(stubs.keychain.get(KEY), 'deep-tok', `${scheme}: a used code changes nothing`);
            assert.strictEqual(seen.errorBoxes.length, 1);
            ok(`${scheme}://auth with a used code: ignored`);
        }

        // Without this app's own code nothing is stored, signed in or not.
        // The dialog would answer Connect, so only the code check stands in
        // the way.
        for (const paired of [false, true]) {
            for (const [what, state] of [['no code', undefined], ['another code', 'A'.repeat(43)]]) {
                for (const waiting of [false, true]) {
                    await launch(paired ? { serverUrl: NEW, token: 'tok' } : {});
                    const real = waiting ? await startBrowserSignIn() : null;
                    dialogResponse = 1;
                    await follow(authLink('quework-desktop', { state, token: 'other-tok' }));
                    const when = `${paired ? 'signed in' : 'signed out'}, ${waiting ? 'sign-in waiting' : 'none waiting'}, ${what}`;
                    assert.strictEqual(stubs.keychain.get(KEY), paired ? 'tok' : undefined, `${when}: token unchanged`);
                    assert.strictEqual(stubs.store.get('serverUrl'), paired ? NEW : undefined, `${when}: host unchanged`);
                    assert.strictEqual(seen.dialogs.length, 0, `${when}: not even asked`);
                    assert.strictEqual(seen.errorBoxes.length, 1, `${when}: the user is told`);
                    if (waiting) {
                        await follow(authLink('quework-desktop', { state: real }));
                        assert.strictEqual(stubs.keychain.get(KEY), 'deep-tok', `${when}: the real answer still works`);
                    }
                }
            }
        }
        ok('an auth link without the code of a sign-in under way: ignored, signed in or not, and it does not cancel that sign-in');

        // The right code for another server.
        await launch({});
        dialogResponse = 1;
        {
            const state = await startBrowserSignIn();
            await follow(authLink('quework-desktop', { state, url: OTHER }));
            assert.strictEqual(stubs.keychain.size, 0);
            assert.strictEqual(stubs.store.has('serverUrl'), false);
            assert.strictEqual(seen.errorBoxes.length, 1);
        }
        ok('an auth link naming another server than the sign-in was started for: ignored');

        // Cancel in the dialog stores nothing.
        await launch({ serverUrl: NEW, token: 'tok' });
        {
            const state = await startBrowserSignIn(OTHER);
            await follow(authLink('quework-desktop', { state, url: OTHER, firm: 'Other\u202e\nFirm' }));
            assert.strictEqual(seen.dialogs.length, 1);
            assert.strictEqual(seen.dialogs[0].message, 'Connect to Other Firm?', 'the name is shown on one line, cleaned');
            assert.match(seen.dialogs[0].detail, /Address: otherfirm\.quework\.app\nNow connected to: caputa\.quework\.app/);
            assert.strictEqual(stubs.keychain.get(KEY), 'tok');
            assert.strictEqual(stubs.store.get('serverUrl'), NEW);
        }
        ok('Cancel in "Connect to this firm?": token and host unchanged');

        // A PC that can store nothing safely: signed in for this run only.
        await launch({});
        {
            const keytar = require('keytar');
            const origSet = keytar.setPassword;
            keytar.setPassword = async () => { throw new Error('keychain locked'); };
            safe.control.available = false;
            dialogResponse = 1;
            try {
                await follow(authLink('quework-desktop', { state: await startBrowserSignIn() }));
            } finally {
                keytar.setPassword = origSet;
            }
            assert.ok(!JSON.stringify([...stubs.store]).includes('deep-tok'), 'the token is nowhere in the settings');
            assert.strictEqual(await handlers['migration:is-authenticated'](), true, 'signed in for this run');
            assert.ok(seen.notifications.some(n => /sign in again after a restart/.test(n.body)), 'and the user is told');
        }
        ok('no safe place for the token: signed in until the app closes, and the user is told');

        // The same rules for the new scheme: a host off the allowlist is
        // refused and its token never stored.
        await launch({});
        await follow(`quework-desktop://auth?token=evil-tok&url=${encodeURIComponent('https://evil.example')}`);
        assert.strictEqual(stubs.keychain.size, 0, 'no token saved for a rejected host');
        assert.strictEqual(stubs.store.has('serverUrl'), false, 'no host saved');
        assert.strictEqual(seen.errorBoxes.length, 1, 'the user is told the link was ignored');
        ok('quework-desktop://auth with a host off the allowlist: refused, nothing stored');

        // A connect link fills in the sign-in window and stores nothing.
        await launch({ serverUrl: NEW, token: 'tok' });
        dialogResponse = 1;
        await follow(`quework-desktop://connect?url=${encodeURIComponent(OTHER)}`);
        assert.strictEqual(stubs.store.get('serverUrl'), NEW, 'the host is unchanged');
        assert.strictEqual(stubs.keychain.get(KEY), 'tok');
        assert.strictEqual(await handlers['auth:get-sign-in-url'](), OTHER, 'the sign-in window shows the address');
        assert.strictEqual(await handlers['get-server-url'](), NEW, 'and File Upload still shows the real one');
        assert.match(await handlers['auth:get-startup-notice'](), /connected to caputa\.quework\.app.*switch to otherfirm\.quework\.app/);
        {
            const win = seen.windows.find(w => w.file === 'login.html');
            await follow(`quework-desktop://connect?url=${encodeURIComponent(OTHER)}`);
            assert.ok(win.sent.some(([ch]) => ch === 'sign-in-refresh'), 'an open window starts over');
            win.close();
            assert.strictEqual(await handlers['auth:get-sign-in-url'](), NEW, 'gone once the window closes');
            assert.strictEqual(await handlers['auth:get-startup-notice'](), null);
        }
        ok('quework-desktop://connect to another firm, signed in: only fills in the sign-in window');

        await launch({});
        await follow(`quework-desktop://connect?url=${encodeURIComponent(NEW)}`);
        assert.strictEqual(stubs.store.has('serverUrl'), false, 'nothing stored');
        assert.strictEqual(await handlers['auth:get-sign-in-url'](), NEW);
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html']);
        ok('quework-desktop://connect, signed out: fills in the sign-in window, stores nothing');

        await launch({ serverUrl: NEW, token: 'tok' });
        await follow(`quework-desktop://connect?url=${encodeURIComponent(NEW)}`);
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['migration.html'], 'no sign-in window');
        ok('quework-desktop://connect to the current firm: File Upload');

        // Pasting a token asks too, with the address.
        await launch({});
        assert.deepStrictEqual(await handlers['auth:login']({}, { serverUrl: NEW, token: 'pasted' }), { success: false, error: 'Not connected.' });
        assert.match(seen.dialogs[0].detail, /Address: caputa\.quework\.app/);
        assert.strictEqual(stubs.keychain.size, 0);
        assert.strictEqual(stubs.store.has('serverUrl'), false);
        ok('a pasted token: asks with the address, and Cancel stores nothing');

        // A sign-in the server no longer accepts says so.
        rec.control.failWith = Object.assign(new Error('401'), { response: { status: 401 } });
        try {
            await launch({ serverUrl: NEW, token: 'tok' });
        } finally {
            rec.control.failWith = null;
        }
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html']);
        assert.match(await handlers['auth:get-startup-notice'](), /sign-in has ended.*90 days/);
        ok('startup with a sign-in the server refuses: the sign-in window says why');

        // The way back from Quework in the browser: the sign-in window, not a
        // File Upload window that is not running.
        await follow(`quework-desktop://connect?url=${encodeURIComponent(NEW)}`);
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html']);
        assert.match(await handlers['auth:get-startup-notice'](), /sign-in has ended/, 'still says why');
        await follow(`quework-desktop://connect?url=${encodeURIComponent(OTHER)}`);
        assert.doesNotMatch(await handlers['auth:get-startup-notice'](), /is connected to/);
        ok('a connect link after the sign-in ended: the sign-in window');

        rec.control.failWith = Object.assign(new Error('403'), { response: { status: 403 } });
        try {
            await launch({ serverUrl: NEW, token: 'tok' });
        } finally {
            rec.control.failWith = null;
        }
        assert.match(await handlers['auth:get-startup-notice'](), /not accepting this sign-in at the moment/);
        assert.strictEqual(stubs.keychain.get(KEY), 'tok');
        ok('startup with a 403 (a locked firm): does not claim the sign-in ended');

        {
            const keytar = require('keytar');
            const { getPassword, setPassword } = keytar;
            keytar.getPassword = async () => { throw new Error('keychain busy'); };
            try {
                await launch({ serverUrl: NEW });
                stubs.keychain.set(KEY, 'tok');
                await new Promise(r => setTimeout(r, 700));
            } finally {
                keytar.getPassword = getPassword;
            }
            assert.match(await handlers['auth:get-startup-notice'](), /could not read your saved sign-in.*Nothing was removed/);
            assert.strictEqual(stubs.keychain.get(KEY), 'tok');
            ok('startup with an unreadable keychain: says so, removes nothing');

            // An older version's copy on a PC that can store nothing safely.
            keytar.setPassword = async () => { throw new Error('keychain locked'); };
            launchWithEncryption = false;
            try {
                await launch({ serverUrl: NEW, token: 'tok' });
            } finally {
                keytar.setPassword = setPassword;
                launchWithEncryption = true;
            }
            assert.deepStrictEqual(seen.windows.map(w => w.file), ['migration.html'], 'still signed in');
            assert.ok(seen.notifications.some(n => /sign in again after a restart/.test(n.body)));
            assert.strictEqual(stubs.store.has('_token') || stubs.store.has('_tokenEncrypted'), false);
            ok('startup when the old copy has no safe place: resumes for this run and says so');
        }

        // Changing firms, with the settings file failing at each write in
        // turn: a token is never left with the other firm's address.
        {
            const keytar = require('keytar');
            const { setPassword, deletePassword } = keytar;
            const { set, delete: del } = stubs.store;
            const failures = {
                'one write fails': (i, n) => i === n,
                'locked from then on': (i, n) => i >= n,
                'closed at that point': (i, n) => i >= n,
            };
            for (const encrypted of [false, true]) {
                for (const [how, fails] of Object.entries(failures)) {
                    let n = 0;
                    for (let finished = false; !finished; n++) {
                        assert.ok(n < 20, 'the sign-in finishes once no write fails');
                        await launch({ serverUrl: NEW, token: 'tok' });
                        const state = await startBrowserSignIn(OTHER);
                        dialogResponse = 1;
                        let writes = 0;
                        const guarded = real => function (...args) {
                            if (fails(writes++, n)) throw new Error('EPERM: settings file locked');
                            return real.apply(this, args);
                        };
                        stubs.store.set = guarded(set);
                        stubs.store.delete = guarded(del);
                        if (encrypted) keytar.setPassword = async () => { throw new Error('keychain locked'); };
                        if (how === 'closed at that point') keytar.deletePassword = async () => { throw new Error('closed'); };
                        try {
                            await follow(authLink('quework-desktop', { state, url: OTHER }));
                        } finally {
                            Object.assign(stubs.store, { set, delete: del });
                            Object.assign(keytar, { setPassword, deletePassword });
                        }
                        assert.strictEqual(seen.dialogs[0].defaultId, 0, 'changing firms: Enter does not connect');
                        finished = seen.errorBoxes.length === 0;

                        // What the next launch would find.
                        delete require.cache[path.join(SRC, 'auth.js')];
                        const next = require(path.join(SRC, 'auth.js'));
                        const pair = [next.getServerUrl(), await next.getToken()];
                        const at = `${encrypted ? 'encrypted' : 'keychain'}, ${how}, write ${n}: ${pair}`;
                        if (finished) assert.deepStrictEqual(pair, [OTHER, 'deep-tok'], at);
                        else if (n === 0) assert.deepStrictEqual(pair, [NEW, 'tok'], at);
                        else assert.strictEqual(pair[0], '', at);
                        if (!finished) assert.match(seen.errorBoxes[0], /Could not finish signing in/);
                    }
                    assert.ok(n > 4, `precondition: several writes were tried (${n})`);
                }
            }
        }
        ok('a settings file that fails at any write during a change of firm: the old pair, or no address at all');

        // "Connected" follows the sign-in and the sign-out, not the token.
        {
            await launch({});
            dialogResponse = 1;
            await follow(authLink('quework-desktop', { state: await startBrowserSignIn() }));
            const closeAll = () => seen.windows.splice(0).forEach(w => w.close());
            closeAll();
            const link = `quework-desktop://connect?url=${encodeURIComponent(NEW)}`;
            const opened = () => seen.windows.map(w => w.file);
            await follow(link);
            assert.deepStrictEqual(opened(), ['migration.html'], 'after a sign-in: File Upload');

            // Sign out with the sign-in window already open for another firm.
            await follow(`quework-desktop://connect?url=${encodeURIComponent(OTHER)}`);
            const login = seen.windows.find(w => w.file === 'login.html');
            assert.match(await handlers['auth:get-startup-notice'](), /is connected to/);
            const refreshes = () => login.sent.filter(([ch]) => ch === 'sign-in-refresh').length;
            const before = refreshes();
            await handlers['auth:sign-out']();
            assert.strictEqual(refreshes(), before + 1, 'the open window starts over');
            assert.strictEqual(await handlers['auth:get-startup-notice'](), null, 'no longer says connected');
            const sent = rec.calls.length;
            await assert.rejects(require(path.join(SRC, 'uploader.js')).searchClients('x'), /Not authenticated/);
            assert.strictEqual(rec.calls.length, sent, 'nothing sent after a sign-out');

            closeAll();
            await follow(link);
            assert.deepStrictEqual(opened(), ['login.html'], 'after a sign-out: the sign-in window');
        }
        ok('a connect link opens File Upload while connected and the sign-in window after a sign-out');

        // A sign-in made while the startup check waits for the network wins.
        {
            let release;
            await launch({ serverUrl: NEW, token: 'tok', gate: new Promise(r => { release = r; }) });
            assert.deepStrictEqual(seen.windows, [], 'precondition: startup is still waiting');
            const state = await startBrowserSignIn(OTHER);
            dialogResponse = 1;
            await follow(authLink('quework-desktop', { state, url: OTHER }));
            release();
            await tick();
            assert.deepStrictEqual(seen.windows.map(w => w.file), ['migration.html']);
            assert.strictEqual(seen.watchStarts, 1, 'started once');
            await handlers['migration:is-authenticated']();
            rec.calls.length = 0;
            await require(path.join(SRC, 'uploader.js')).searchClients('x').catch(() => {});
            assert.ok(rec.calls.length && rec.calls.every(c => c.baseURL === OTHER), 'uploads go to the new firm');
        }
        ok('a sign-in during a slow startup check is not replaced by its result');

        // Any other scheme is not a deep link: the token in it is never read.
        await launch({});
        appListeners['second-instance']({}, ['Quework Desktop.exe',
            `quework://auth?token=x-tok&url=${encodeURIComponent(NEW)}`,
            `evil-desktop://auth?token=x-tok&url=${encodeURIComponent(NEW)}`]);
        await tick();
        assert.strictEqual(stubs.keychain.size, 0, 'nothing saved');
        assert.strictEqual(stubs.store.has('serverUrl'), false);
        ok('a URL in any other scheme is not treated as a deep link');
    }

    // ─── A rejected host starts none of it ─────────────────────────
    for (const bad of ['https://evil.example', 'https://caputa.quework.app.evil.com']) {
        await launch({ serverUrl: bad, token: 'tok' });
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html'], 'only the sign-in window opens');
        assert.deepStrictEqual(rec.calls, [], 'no API client built, nothing sent');
        assert.strictEqual(seen.queues, 0, 'no MigrationQueue');
        assert.strictEqual(seen.autoResumes, 0, 'no autoResume');
        assert.strictEqual(reconnectLoops(), 0, 'no 30s reconnect loop');
        assertUpdatesStarted(`stored ${bad}`);
        assertLaunchOrder(`stored ${bad}`);
        assert.strictEqual(seen.watchStarts, 0, 'no watcher');
        assert.strictEqual(stubs.store.has('serverUrl'), false, 'host cleared');
        assert.strictEqual(stubs.store.has('_token'), false, 'fallback token cleared');
        assert.strictEqual(stubs.keychain.size, 0, 'keychain token cleared');
        const notice = await handlers['auth:get-startup-notice']();
        assert.ok(notice && notice.includes(new URL(bad).hostname), `the sign-in window names the host: ${notice}`);
        assert.ok(stubs.logs.some(l => l.includes('[startup] Stored server URL rejected')), 'logged');
        ok(`stored ${bad}: sign-in window with notice; no client, queue, loop, watcher or request; updates still start`);

        // The IPC handlers registered at load are still reachable from a window.
        const search = await handlers['clients:search']({}, 'smith');
        assert.ok(search.error, 'search answers with an error');
        const folders = await handlers['clients:folders']({}, 1);
        assert.deepStrictEqual(folders.folders, []);
        const upload = await handlers['upload:file']({}, { filePath: __filename, clientId: 1, folderPath: '', filename: 'x.pdf' });
        assert.strictEqual(upload.success, false, 'upload refused');
        assert.strictEqual(handlers['migration:start'], undefined, 'no queue IPC registered');
        assert.deepStrictEqual(rec.calls, [], 'still nothing sent');
        ok(`stored ${bad}: search, folders and upload IPC answer without a request`);

        // Settings > Save is not gated on a valid host: it does start the
        // watcher. What keeps that harmless is the API side — a watched file
        // can only reach upload:file, which refuses without a request.
        const saved = await handlers['settings:save']({}, { watchPath: 'C:/fake/QueworkWatch', moveAfterUpload: true });
        assert.deepStrictEqual(saved, { success: true });
        assert.strictEqual(seen.watchStarts, 1, 'Settings > Save starts the watcher even signed out');
        const again = await handlers['upload:file']({}, { filePath: __filename, clientId: 1, folderPath: '', filename: 'x.pdf' });
        assert.strictEqual(again.success, false);
        assert.ok(/Not authenticated/.test(again.error), `refused as not authenticated: ${again.error}`);
        assert.ok((await handlers['clients:search']({}, 'smith')).error);
        assert.deepStrictEqual(rec.calls, [], 'a running watcher still sends nothing');
        ok(`stored ${bad}: Settings > Save starts the watcher, but upload and search still send nothing`);
    }

    // ─── A throw after the host check ──────────────────────────────
    {
        // getToken()'s read of the revocation flag throws. That is past
        // resolveStartup's own catch, so only the whenReady wrapper stands
        // between it and a startup with no window.
        // The stub store asks has() before get(), so the read is made to
        // throw at has() — as electron-store's own get() would.
        const realHas = stubs.store.has;
        let flagReads = 0;
        stubs.store.has = function (key) {
            if (key === '_keychainTokenRevoked') {
                flagReads++;
                throw new Error('EIO: settings file unreadable');
            }
            return realHas.call(this, key);
        };
        try {
            await launch({ serverUrl: NEW, token: 'tok' });
        } finally {
            stubs.store.has = realHas;
        }
        assert.ok(flagReads >= 1, 'precondition: the flag read really threw');
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html'], 'the sign-in window opens');
        const notice = await handlers['auth:get-startup-notice']();
        assert.ok(notice && notice.includes('EIO') && notice.includes('Nothing was removed'), `the notice carries the error: ${notice}`);
        assert.ok(stubs.logs.some(l => l.includes('[startup] Startup check failed') && l.includes('EIO')), 'logged');
        assert.deepStrictEqual(rec.calls, [], 'nothing sent');
        assert.strictEqual(seen.queues + seen.watchStarts + reconnectLoops(), 0, 'nothing started');
        assertUpdatesStarted('startup threw');
        assert.strictEqual(stubs.store.get('serverUrl'), NEW, 'host kept');
        assert.strictEqual(stubs.keychain.get('TaxOneDesktop/api-token'), 'tok', 'keychain token kept');
        ok("getToken's flag read throws: sign-in window with the error, nothing cleared, nothing sent; updates still start");
    }

    // ─── A keychain that will not let go of the token ──────────────
    {
        const keytar = require('keytar');
        const origDelete = keytar.deletePassword;
        keytar.deletePassword = async () => { throw new Error('keychain locked'); };
        try {
            await launch({ serverUrl: 'https://evil.example', token: 'tok' });
        } finally {
            keytar.deletePassword = origDelete;
        }
        assert.strictEqual(stubs.keychain.size, 1, 'precondition: the keychain delete really failed');
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html']);

        // A connect link afterwards must not find a signed-in user: it opens
        // File Upload for one, the sign-in window otherwise.
        appListeners['second-instance']({}, ['Quework Desktop.exe', 'taxone-desktop://connect']);
        await tick();
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['login.html'],
            'the link must not open File Upload on the strength of the revoked keychain token');
        assert.deepStrictEqual(rec.calls, [], 'nothing sent');
        ok('keychain delete fails: a later connect link still finds the user signed out');
    }

    // ─── Until a valid host is stored again ────────────────────────
    {
        dialogResponse = 1;
        const r = await handlers['auth:login']({}, { serverUrl: NEW, token: 'new-tok' });
        assert.deepStrictEqual(r, { success: true, serverUrl: NEW, remembered: true });
        assert.strictEqual(stubs.store.get('serverUrl'), NEW);
        assert.strictEqual(seen.queues, 1, 'the queue starts after a valid sign-in');
        assert.strictEqual(seen.watchStarts, 1);
        assert.strictEqual(reconnectLoops(), 1);
        assert.strictEqual(await handlers['auth:get-startup-notice'](), null, 'the notice is cleared');
        ok('signing in with a valid host starts the watcher, queue and loop, and clears the notice');
    }

    // ─── An updater that will not load costs updates, nothing else ─
    {
        updaterLoadError = new Error("Cannot find module 'electron-updater'");
        try {
            await launch({ serverUrl: NEW, token: 'tok' });
        } finally {
            updaterLoadError = null;
        }
        assert.deepStrictEqual(seen.windows.map(w => w.file), ['migration.html']);
        assert.strictEqual(seen.queues, 1);
        assert.strictEqual(seen.watchStarts, 1);
        assert.strictEqual(reconnectLoops(), 1);
        assert.ok(stubs.logs.some(l => l.includes("[updater] Not started: Cannot find module 'electron-updater'")), 'logged');
        assert.ok(!seen.intervals.includes(CHECK_INTERVAL_MS), 'no update checks scheduled');
        assert.ok(!(seen.menu || []).some(i => /Update/.test(i.label || '')), 'no update items in the tray');
        ok('electron-updater failing to load is logged; the window, watcher, queue and loop all start as normal');
    }

    // ─── Updates in the tray ───────────────────────────────────────
    {
        await launch({ serverUrl: NEW, token: 'tok' });
        const item = prefix => (seen.menu || []).find(i => typeof i.label === 'string' && i.label.startsWith(prefix));
        assert.ok(item('Check for Updates'), 'Check for Updates is in the tray');
        assert.strictEqual(item('Restart to Update'), undefined, 'nothing to restart for yet');

        item('Check for Updates').click();
        await tick();
        assert.strictEqual(seen.updateChecks, 1, 'the tray item checks');
        assert.ok(seen.notifications.some(n => /1\.2\.0 is up to date/.test(n.body)), 'and says the result');
        ok('Check for Updates checks on demand and reports the result');

        autoUpdater.emit('update-downloaded', { version: '1.2.1' });
        assert.ok(item('Restart to Update (1.2.1)'), 'offered once downloaded');
        const restart = async () => { item('Restart to Update').click(); await tick(); };

        queueStats = { pending: 1, queueStatus: 'paused' };
        await restart();
        assert.deepStrictEqual(seen.installs, [], 'not with a pending queue file');
        assert.match(seen.dialogs.pop().detail, /1 file\(s\) waiting in the upload queue/);
        queueStats = {};

        seen.onFile({ fileName: 'a.pdf', filePath: 'C:/fake/QueworkWatch/a.pdf' });
        await restart();
        assert.deepStrictEqual(seen.installs, [], 'not with an unconfirmed watched file');
        assert.match(seen.dialogs.pop().detail, /1 watched file\(s\) waiting for you to confirm/);
        await handlers['queue:next']();

        let release;
        rec.control.gate = new Promise(r => { release = r; });
        const upload = handlers['upload:file']({}, { filePath: __filename, clientId: 1, folderPath: '', filename: 'x.pdf' });
        await tick();
        await restart();
        assert.deepStrictEqual(seen.installs, [], 'not with a confirm-window upload in flight');
        assert.match(seen.dialogs.pop().detail, /1 file\(s\) uploading from the confirm window/);
        release();
        await upload;
        rec.control.gate = null;

        await restart();
        assert.deepStrictEqual(seen.installs, [[true, true]], 'installs once nothing is in flight');
        assert.deepStrictEqual(seen.dialogs, []);
        ok("Restart to Update refuses for main.js's queue, unconfirmed files and confirm-window uploads, then installs");
    }

    // ─── The version line ──────────────────────────────────────────
    for (const [when, opts] of [['signed in', { serverUrl: NEW, token: 'tok' }], ['signed out', {}]]) {
        await launch(opts);
        const labels = seen.menu.map(i => i.label);
        const at = labels.indexOf('Version 1.2.0');
        assert.ok(at !== -1, `${when}: a version line in ${JSON.stringify(labels)}`);
        assert.strictEqual(labels[at - 1], 'Quework Desktop', `${when}: right under the header`);
        assert.strictEqual(seen.menu[at].enabled, false, `${when}: a label, not an action`);
        assert.strictEqual(seen.menu[at].click, undefined);
        ok(`the tray shows the running version under the header (${when})`);
    }

    // ─── Restart to Update after the update was withdrawn ──────────
    {
        await launch({ serverUrl: NEW, token: 'tok' });
        const item = prefix => (seen.menu || []).find(i => typeof i.label === 'string' && i.label.startsWith(prefix));
        autoUpdater.emit('update-downloaded', { version: '1.2.1' });
        const stale = item('Restart to Update (1.2.1)');
        assert.ok(stale, 'offered once downloaded');

        // A check withdraws it (the latest release is now the older 1.2.0)
        // while a menu built before still shows the item.
        autoUpdater.checkForUpdates = async () => ({ isUpdateAvailable: false, updateInfo: { version: '1.2.0' } });
        item('Check for Updates').click();
        await tick();
        assert.strictEqual(item('Restart to Update'), undefined, 'the rebuilt menu no longer offers it');

        stale.click();
        await tick();
        assert.deepStrictEqual(seen.installs, [], 'nothing installs');
        assert.strictEqual(seen.dialogs.length, 1);
        const d = seen.dialogs.pop();
        assert.strictEqual(d.title, 'Update no longer available');
        assert.match(d.message, /withdrawn/);
        assert.doesNotMatch(`${d.message} ${d.detail}`, /uploading or waiting/, 'not the work-in-flight wording');
        ok('Restart to Update on a withdrawn update says it was withdrawn, not that files are uploading');
    }

    // ─── The tray flyout (Batch DT3) ───────────────────────────────
    {
        await launch({ serverUrl: NEW, token: 'tok' });
        const labels = () => seen.menu.filter(i => i.label).map(i => i.label);
        assert.ok(labels().includes('Open Quework Desktop'), 'the right-click menu opens the flyout too');
        assert.strictEqual(seen.windows.filter(w => w.file === 'flyout.html').length, 0, 'not made until clicked');

        // Before the flyout exists, nothing can call its IPC.
        const stranger = { id: 'some other window' };
        assert.strictEqual(await handlers['flyout:get-state']({ sender: stranger }), null);
        assert.deepStrictEqual(await handlers['flyout:action']({ sender: stranger }, 'quit'), { ok: false });

        seen.tray.events.click();
        const fw = seen.windows.find(w => w.file === 'flyout.html');
        assert.ok(fw && fw.visible, 'a left-click opens the flyout');
        assert.strictEqual(fw.opts.webPreferences.sandbox, true);
        assert.strictEqual(path.basename(fw.opts.webPreferences.preload), 'preload-flyout.js');
        const pushed = fw.sent.find(([ch]) => ch === 'flyout:state');
        assert.ok(pushed && pushed[1].version === '1.2.0' && pushed[1].serverHost === 'caputa.quework.app', 'it gets the state on open');
        assert.strictEqual(pushed[1].openCount, 1);

        const own = { sender: fw.webContents };
        const state = await handlers['flyout:get-state'](own);
        assert.strictEqual(state.status.kind, 'ok');
        assert.deepStrictEqual(state.autoLaunch, { on: false, disabledElsewhere: true }, 'Task Manager state reaches the flyout');
        assert.strictEqual(await handlers['flyout:get-state']({ sender: stranger }), null, 'another window still gets nothing');
        assert.deepStrictEqual(await handlers['flyout:action']({ sender: stranger }, 'settings'), { ok: false });
        assert.strictEqual(seen.windows.some(w => w.file === 'settings.html'), false, 'and nothing ran');

        // Only listed actions, by name; nothing else.
        for (const bad of ['open-flyout', 'constructor', '__proto__', 'toString', 42, null, 'eval']) {
            assert.deepStrictEqual(await handlers['flyout:action'](own, bad), { ok: false }, String(bad));
        }
        assert.deepStrictEqual(await handlers['flyout:action'](own, 'settings'), { ok: true });
        assert.ok(seen.windows.some(w => w.file === 'settings.html'), 'a listed action runs');
        assert.strictEqual(fw.visible, false, 'and the flyout gets out of the way');

        // Start with Windows from the flyout: ticking it turns a
        // Task-Manager-disabled entry back on.
        seen.tray.events.click();
        await handlers['flyout:action'](own, 'toggle-auto-launch');
        assert.deepStrictEqual(seen.loginItemWrites.pop(), { openAtLogin: true, path: process.execPath, enabled: true });
        assert.strictEqual(fw.visible, true, 'a toggle keeps the flyout open');

        // Height reports from another window are ignored.
        handlers['on:flyout:height']({ sender: stranger }, 900);
        const before = fw.bounds.height;
        handlers['on:flyout:height']({ sender: fw.webContents }, 300);
        assert.notStrictEqual(fw.bounds.height, before);
        handlers['on:flyout:height']({ sender: stranger }, 900);
        assert.strictEqual(fw.bounds.height, 300, 'a stranger cannot resize it');
        ok('flyout: opens on left-click with state; IPC only from its own page; only listed actions run');
    }

    // ─── Quit with files waiting, and files from while closed ──────
    {
        await launch({ serverUrl: NEW, token: 'tok', move: true });
        assert.strictEqual(seen.watchOpts.includeExisting, true, 'with Move to Uploaded on, files already there are offered');

        assert.strictEqual(typeof seen.watchOpts.offerExisting, 'function', 'filtered by the last snapshot');

        // Existing files wait quietly: no confirm window per file, and the
        // same file is not added twice.
        const info = { fileName: 'a.pdf', filePath: 'C:/fake/QueworkWatch/a.pdf' };
        assert.strictEqual(seen.onFile(info, { existing: true }), true);
        assert.strictEqual(seen.onFile(info, { existing: true }), false, 'a file already waiting is not taken again');
        assert.strictEqual(seen.windows.filter(w => w.file === 'confirm-upload.html').length, 0);
        seen.watchOpts.onReady(1);
        assert.deepStrictEqual(seen.snapshots.pop(), ['C:/fake/QueworkWatch/a.pdf'], 'the snapshot is saved after the first scan');
        assert.ok(seen.notifications.some(n => /1 file is waiting in your watch folder/.test(n.body)), 'one notification says how many');
        assert.ok(seen.menu.some(i => i.label === '1 file waiting to be filed: Review…'), 'and the tray has it once');
        assert.match(seen.tray.tooltip, /Needs your attention/);

        // Quit asks; Cancel keeps it running.
        seen.menu.find(i => i.label === 'Quit Quework Desktop').click();
        await tick();
        const d = seen.dialogs.pop();
        assert.match(d.message, /1 file has not been uploaded yet/);
        assert.match(d.detail, /offers them again the next time it starts/);
        assert.strictEqual(seen.quits, 0, 'Cancel (the default) does not quit');

        // Review opens the confirm window for it.
        seen.menu.find(i => i.label === '1 file waiting to be filed: Review…').click();
        assert.strictEqual(seen.windows.filter(w => w.file === 'confirm-upload.html').length, 1);

        await handlers['queue:next']();
        ok('files from while closed wait quietly with one notification; Quit asks while files wait');

        // Settings > Save restarts the watcher: old files are not offered again.
        await handlers['settings:save']({}, { watchPath: 'C:/fake/QueworkWatch', moveAfterUpload: true });
        assert.strictEqual(seen.watchOpts.includeExisting, false, 'only the first watch of a run looks at old files');
        ok('a Settings > Save restart never offers old files again');

        // Sign out, then in again: files that landed meanwhile are looked for.
        await handlers['auth:sign-out']();
        dialogResponse = 1;
        await handlers['auth:login']({}, { serverUrl: NEW, token: 'tok-2' });
        assert.strictEqual(seen.watchOpts.includeExisting, true, 'the first watch after a sign-in looks again');
        assert.strictEqual(typeof seen.watchOpts.offerExisting, 'function', 'against the snapshot');
        ok('after sign out and in, the first watch compares the folder with the snapshot again');
    }
    {
        // Uploaded but not moved on (closed with X, or "Uploaded!" still showing).
        await launch({ serverUrl: NEW, token: 'tok', move: true });
        const uploader = require(path.join(SRC, 'uploader.js'));
        uploader.uploadFile = async (fp, clientId, folderPath, filename) => ({ filename });
        const scan = { fileName: 'Scan.pdf', filePath: 'C:/fake/QueworkWatch/Scan.pdf' };
        seen.onFile({ ...scan }, { existing: false });
        const cw = seen.windows.find(w => w.file === 'confirm-upload.html');
        assert.ok(cw, 'a new file opens the confirm window');
        const res = await handlers['upload:file']({}, { filePath: scan.filePath, clientId: 1, folderPath: '', filename: 'Scan.pdf', clientName: 'Sample Client' });
        assert.strictEqual(res.success, true);
        assert.strictEqual(seen.menu.some(i => /waiting to be filed/.test(i.label)), false, 'an uploaded file is not waiting');
        seen.menu.find(i => i.label === 'Quit Quework Desktop').click();
        await tick();
        assert.deepStrictEqual(seen.dialogs, [], 'and Quit does not ask about it');
        assert.strictEqual(seen.quits, 1);

        // The scanner reuses the name: the next page at the same path is offered.
        assert.strictEqual(seen.onFile({ ...scan }, { existing: false }), true, 'same path after an upload is a new file');
        assert.ok(seen.menu.some(i => i.label === '1 file waiting to be filed: Review…'));
        assert.strictEqual(cw.sent.at(-1)[1].total, 2, 'the open window hears about it');

        // Closing the window drops the uploaded entry, keeps the new one.
        cw.close();
        assert.deepStrictEqual(await handlers['queue:state'](), { total: 1, current: scan }, 'the new page, not marked uploaded');
        ok('an uploaded file stops counting as waiting; the same path arriving again is offered; closing drops it');

        // Closed while the upload still ran: the finished entry is dropped too.
        let finish;
        uploader.uploadFile = (fp, clientId, folderPath, filename) => new Promise(r => { finish = () => r({ filename }); });
        // The second Scan.pdf is now alone: Review opens a window for it.
        seen.menu.find(i => i.label === '1 file waiting to be filed: Review…').click();
        const cw2 = seen.windows.filter(w => w.file === 'confirm-upload.html').at(-1);
        assert.notStrictEqual(cw2, cw, 'a new confirm window');
        const pending = handlers['upload:file']({}, { filePath: scan.filePath, clientId: 1, folderPath: '', filename: 'Scan.pdf' });
        cw2.close();
        finish();
        await pending;
        assert.deepStrictEqual(await handlers['queue:state'](), { total: 0, current: null }, 'nothing left at the head');
        ok('a confirm window closed during an upload leaves nothing behind');
    }
    {
        await launch({ serverUrl: NEW, token: 'tok' });
        assert.strictEqual(seen.watchOpts.includeExisting, false, 'Move to Uploaded off: only new files, as before');
        seen.menu.find(i => i.label === 'Quit Quework Desktop').click();
        await tick();
        assert.strictEqual(seen.quits, 1, 'nothing waiting: quits without asking');
        assert.deepStrictEqual(seen.dialogs, []);

        seen.onFile({ fileName: 'b.pdf', filePath: 'C:/fake/QueworkWatch/b.pdf' });
        assert.strictEqual(seen.windows.filter(w => w.file === 'confirm-upload.html').length, 1, 'a new file opens the confirm window');
        seen.menu.find(i => i.label === 'Quit Quework Desktop').click();
        await tick();
        assert.match(seen.dialogs.pop().detail, /will not ask about them again/, 'says the truth when they will not be offered again');
        ok('with Move to Uploaded off: new files only, and Quit says the file will not be offered again');
    }

    // ─── Start with Windows in Settings (Batch DT3) ────────────────
    {
        await launch({ serverUrl: NEW, token: 'tok' });
        assert.deepStrictEqual(await handlers['settings:get-auto-launch'](), { on: false, disabledElsewhere: true },
            'a Run value switched off in Task Manager reads as off, not as openAtLogin');
        await handlers['settings:set-auto-launch']({}, true);
        assert.deepStrictEqual(seen.loginItemWrites.pop(), { openAtLogin: true, path: process.execPath, enabled: true });
        await handlers['settings:set-auto-launch']({}, 'yes');
        assert.strictEqual(seen.loginItemWrites.pop().openAtLogin, false, 'only a real true turns it on');
        ok('Settings: Start with Windows reads the Task Manager state and ticking turns it back on');
    }

}

main().then(() => {
    global.setInterval = realSetInterval;
    stubs.restore();
    console.log('');
    console.log(`${passed} passed`);
    process.exit(0);
}).catch(err => {
    console.error(err);
    process.exit(1);
});
