// Certificate verification is never relaxed in this app (ARCHITECTURE.md,
// "TLS"). A value inherited from the user's environment would turn it off for
// every Node HTTPS call, so drop it before anything can connect. The API
// client pins rejectUnauthorized: true, which wins regardless; this covers
// anything that does not go through it. Logged further down, once the
// userData pin has run and debug.log has somewhere to go.
const inheritedTlsOverride = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, nativeTheme, dialog, shell, Notification, screen } = require('electron');
const path = require('path');
const { execFile } = require('child_process');

// ─── userData pin ─────────────────────────────────────────────────
//
// This directory name is an IDENTIFIER, not branding. Do not "fix" it to
// match the Quework display name.
//
// Electron derives userData from productName, and electron-store resolves
// its directory once, at construction time, from app.getPath('userData').
// Every store in this app is constructed at module load, so the pin has to
// run before the first require() below that pulls one in — which is why it
// sits here rather than next to app.setName().
//
// Every existing install keeps its serverUrl, watch folder, token fallback
// and upload queue under "TaxOne Desktop". Letting the renamed productName
// pick the directory instead points the app at a new, empty one: the legacy
// host migration finds nothing to migrate, and every user lands on the login
// screen with their upload queue gone.
const USER_DATA_DIR = 'TaxOne Desktop';
app.setPath('userData', path.join(app.getPath('appData'), USER_DATA_DIR));

const auth = require('./auth');
const watcher = require('./watcher');
const uploader = require('./uploader');
const { MigrationQueue } = require('./migration');
const { registerMigrationIPC, createMigrationUploadFn } = require('./migration-ipc');
const { debugLog } = require('./debug-log');
const { reconcileAutoLaunch, autoLaunchState, autoLaunchSettingsFor, AUTO_LAUNCH_ENTRY_NAME } = require('./auto-launch');
const { retryFailedIfOnline } = require('./reconnect');
const { resolveStartup } = require('./startup');
const { createUpdateController } = require('./updater');
const { isFirstLaunchOfVersion } = require('./update-policy');
const { PROTOCOL_SCHEMES, findProtocolUrl, isProtocolUrl } = require('./protocol');
const { trayIconFile, isTaskbarLight } = require('./tray-icon');
const { buildTrayState, nativeMenuTemplate, trayTooltip } = require('./tray-state');
const { createFlyout } = require('./flyout');
const { createSignInRequests, cleanFirmName } = require('./sign-in-request');
const Store = require('electron-store');
const appStore = new Store();

if (inheritedTlsOverride !== undefined) {
    debugLog(`[tls] Ignored NODE_TLS_REJECT_UNAUTHORIZED (value "${inheritedTlsOverride}") inherited from the environment; certificate verification stays on`);
}
// Not a relaxation — it only adds trust anchors, and whoever can set it can
// as easily add a root to the user's Windows store — but a released build has
// no reason to see it, so leave a record.
if (app.isPackaged && process.env.NODE_EXTRA_CA_CERTS) {
    debugLog(`[tls] NODE_EXTRA_CA_CERTS is set in a released build: ${process.env.NODE_EXTRA_CA_CERTS}`);
}

let tray = null;
let trayMenu = null;
let loginWindow = null;
let settingsWindow = null;
let confirmWindow = null;
let migrationWindow = null;
let migrationQueue = null;
let updates = null;            // the update controller; null when unpackaged or not started
let trayStatus = 'disconnected';
let directUploads = 0;         // confirm-window uploads in flight (upload:file)
let flyout = null;             // the tray flyout (src/flyout.js), made on first open
let flyoutOpenCount = 0;       // goes up on each open, so the page can reset its menu
let trayAlert = false;         // the tray icon shows the attention dot
let trayRefreshTimer = null;
// Confirm-window uploads this run, for the flyout's Recent uploads (the
// queue keeps its own history). Names only, newest first, capped.
const recentDirect = [];

// Why the sign-in window was opened, when there is something to say — e.g. a
// stored host was rejected and cleared. Shown by login.html; cleared by the
// next successful sign-in.
let startupNotice = null;

// The address a connect link asked for, { url, notice }: shown in the sign-in
// window, never stored. Gone once that window closes.
let signInPrefill = null;
// Signed in and running. A stored token alone does not say so: the server may
// have stopped accepting it.
let connected = false;
const signInRequests = createSignInRequests();

// Queue of files pending confirmation — managed here, not in renderer
const pendingFiles = [];
// An entry stays at the head of pendingFiles after its upload until the
// confirm window moves on (Next / Done) or closes; `uploaded` marks it so it
// no longer counts as waiting.
const waitingFiles = () => pendingFiles.filter(f => !f.uploaded);
let existingOffered = false;     // files from while the app was closed: once per run
let watchSnapshotTimer = null;
let quitPromptOpen = false;

// ─── Custom Protocol ─────────────────────────────────────────────

// Both schemes, every launch: quework-desktop:// is the current name and
// taxone-desktop:// stays for links and web builds that still use it. See
// src/protocol.js before removing either.
for (const scheme of PROTOCOL_SCHEMES) {
    if (process.defaultApp) {
        app.setAsDefaultProtocolClient(scheme,
            process.execPath, [path.resolve(process.argv[1])]);
    } else {
        app.setAsDefaultProtocolClient(scheme);
    }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
}

app.on('second-instance', (event, commandLine) => {
    const url = findProtocolUrl(commandLine);
    if (url) {
        handleAuthUrl(url);
    } else {
        showMigrationTool();
    }
});

const NOT_REMEMBERED = 'Signed in, but this PC could not save your sign-in safely. '
    + 'Quework Desktop will ask you to sign in again after a restart.';

// Every sign-in ends here before anything is stored: the token, and the files
// uploaded with it, go to the server named in this dialog.
async function confirmConnection(serverUrl, firmName = '') {
    const current = auth.getServerUrl();
    const { response } = await dialog.showMessageBox({
        type: 'question',
        buttons: ['Cancel', 'Connect'],
        // Changing firms takes a deliberate click.
        defaultId: current && current !== serverUrl ? 0 : 1,
        cancelId: 0,
        title: 'Connect Quework Desktop',
        message: firmName ? `Connect to ${firmName}?` : 'Connect to this Quework address?',
        detail: `Address: ${new URL(serverUrl).host}\n`
            + (current && current !== serverUrl ? `Now connected to: ${current.replace(/^https?:\/\//, '')}\n` : '')
            + '\nFiles you upload from this PC will go to this firm.',
    });
    return response === 1;
}

// After the user confirmed. When the server changes, the old address goes
// first and the new one is written last: whatever interrupts this, a token is
// never stored beside another server's address, and with no address the app
// sends nothing. If the address cannot be removed, nothing has changed.
async function completeSignIn(serverUrl, token) {
    const changing = auth.getServerUrl() !== serverUrl;
    if (changing) auth.forgetServerUrl();
    let remembered;
    try {
        ({ remembered } = await auth.saveToken(token));
        auth.saveServerUrl(serverUrl);
    } catch (err) {
        if (changing) {
            await auth.clearToken().catch(e => debugLog(`[auth] Could not clear the token: ${e.message}`));
            if (connected) endSession();
        }
        throw err;
    }
    uploader.configure(serverUrl, token);
    startupNotice = null;
    signInPrefill = null;
    signInRequests.clear();
    connected = true;

    startWatching();
    initMigrationQueue();
    return { remembered };
}

function ignoredLink(reason, message) {
    debugLog(`[protocol] Link ignored: ${reason}`);
    dialog.showErrorBox('Quework Desktop', `This link was ignored.\n\n${message}`);
}

// quework-desktop://connect[?url=X]: opens the app. The address only fills in
// the sign-in window; it is stored by a completed sign-in, never by a link.
async function handleConnectLink(parsed) {
    const rawServerUrl = parsed.searchParams.get('url');
    let asked = null;
    if (rawServerUrl) {
        const result = auth.validateServerUrl(rawServerUrl);
        if (!result.ok) {
            ignoredLink(result.error, result.error);
            return;
        }
        asked = result.url;
    }

    const current = auth.getServerUrl();
    if (connected && (!asked || asked === current)) {
        showMigrationTool();
        return;
    }

    if (asked) {
        signInPrefill = {
            url: asked,
            notice: connected
                ? `Quework Desktop is connected to ${new URL(current).host}. `
                    + `To switch to ${new URL(asked).host}, sign in below. Otherwise close this window.`
                : null,
        };
    }
    showLogin({ refresh: !!asked });
}

async function handleAuthUrl(url) {
    try {
        // Only our own schemes reach here today (findProtocolUrl), but the
        // check belongs next to the parse, so no future caller can hand this
        // a URL in some other scheme.
        if (!isProtocolUrl(url)) {
            debugLog('[protocol] Ignored a URL that is not in one of our schemes');
            return;
        }
        const parsed = new URL(url);

        if (parsed.hostname === 'connect') {
            await handleConnectLink(parsed);
            return;
        }

        // Default: the end of a browser sign-in
        // (quework-desktop://auth?token=X&url=Y&state=Z&firm=N, or the same
        // under taxone-desktop://)
        const token = parsed.searchParams.get('token');
        const rawServerUrl = parsed.searchParams.get('url');

        if (!token || !rawServerUrl) return;

        const result = auth.validateServerUrl(rawServerUrl);
        if (!result.ok) {
            ignoredLink(result.error, result.error);
            return;
        }

        // Only the answer to a sign-in this app started: see
        // src/sign-in-request.js.
        const match = signInRequests.use(parsed.searchParams.get('state'), result.url);
        if (!match.ok) {
            ignoredLink(`no matching sign-in (${match.reason})`,
                'It does not match a sign-in started in Quework Desktop in the last 15 minutes. '
                + 'To sign in, open Quework Desktop and choose "Sign in with Browser".');
            return;
        }

        if (!(await confirmConnection(result.url, cleanFirmName(parsed.searchParams.get('firm'))))) {
            debugLog('[protocol] Sign-in declined by the user');
            return;
        }

        const { remembered } = await completeSignIn(result.url, token);

        if (loginWindow && !loginWindow.isDestroyed()) {
            loginWindow.close();
        }

        showMigrationTool();

        if (migrationWindow && !migrationWindow.isDestroyed()) {
            migrationWindow.webContents.send('migration:auth-changed', true);
        }

        new Notification({
            title: 'Quework Desktop',
            body: remembered ? 'Successfully signed in.' : NOT_REMEMBERED,
        }).show();
    } catch (err) {
        debugLog(`[protocol] Sign-in failed: ${err.message}`);
        dialog.showErrorBox('Quework Desktop', `Could not finish signing in.\n\n${err.message}`);
    }
}

// ─── App Lifecycle ────────────────────────────────────────────────

app.setName('Quework Desktop');

// Also the registry value name Electron writes the autostart entry under —
// see src/auto-launch.js, which owns the constant.
app.setAppUserModelId(AUTO_LAUNCH_ENTRY_NAME);

app.whenReady().then(async () => {
    if (process.platform === 'darwin') app.dock.hide();

    if (!appStore.get('hasLaunched')) {
        app.setLoginItemSettings({ openAtLogin: true, path: process.execPath });
        appStore.set('hasLaunched', true);
    }

    reconcileAutoLaunch();

    // Both migrations are one-time and guarded (see auth.js and watcher.js),
    // and each is wrapped on its own. They write to electron-store, which
    // touches the disk and can fail — a locked file, a full volume, a
    // corrupted JSON. A throw here would reject the whenReady promise and
    // take the tray, the watcher and the upload queue with it, which is far
    // worse than an un-migrated setting. Separate blocks so a failed host
    // migration does not also skip the watch folder one.
    try {
        if (auth.migrateLegacyHost()) {
            debugLog('[migration] Re-pointed persisted host taxone.cpa -> caputa.quework.app');
        }
    } catch (err) {
        debugLog(`[migration] Host migration failed, leaving serverUrl alone: ${err.message}`);
    }

    try {
        if (watcher.migrateLegacyWatchPath()) {
            debugLog('[migration] Pinned watch folder to the legacy ~/TaxoneWatch');
        }
    } catch (err) {
        debugLog(`[migration] Watch folder migration failed, leaving watchPath alone: ${err.message}`);
    }

    // After the migrations, not before: createTray() renders the watch path
    // into the tray menu, and on an install that is not signed in nothing
    // rebuilds that menu afterwards — startWatching() is what normally calls
    // updateTrayMenu() again, and it never runs. Creating the tray first
    // would leave such a user looking at ~/QueworkWatch while the app
    // actually watches ~/TaxoneWatch.
    createTray();

    // Before the host check, not after: resolveStartup() returns early to
    // the sign-in window for a rejected host, and a signed-out install is
    // exactly the one that may need an update (a widened allowlist, say).
    // Updates go to GitHub, never to the stored host, and send no token.
    // Only the bookkeeping runs here; electron-updater itself loads on the
    // next turn of the event loop, after the host check has started.
    startUpdates();

    // After the host migration, before anything authenticated: the stored
    // host is validated here, and a rejected one is cleared with the token
    // (see enforcePersistedServerUrl in auth.js). On 'login' nothing below
    // runs — no client, no watcher, no upload queue, no reconnect loop —
    // until a sign-in stores a valid host again.
    // resolveStartup handles a failed host check itself, but anything after
    // it — getToken()'s store read, say — can still throw. Uncaught, that
    // rejects whenReady and leaves the user with a tray and no window. Stop
    // instead: log, send nothing, remove nothing, open the sign-in window.
    let decision;
    try {
        decision = await resolveStartup({ auth, uploader });
    } catch (err) {
        debugLog(`[startup] Startup check failed; not resuming, nothing removed: ${err.message}`);
        decision = {
            action: 'login',
            notice: `Quework Desktop could not start normally (${err.message}), so it has not connected. `
                + 'Nothing was removed. Restart the app to try again, or sign in below.',
        };
    }
    // The tray allows a sign-in while the check waits for the network. That
    // sign-in is newer than this answer and has started everything itself.
    if (connected) return;

    if (decision.action === 'login') {
        startupNotice = decision.notice || null;
        showLogin();
        return;
    }

    const { serverUrl, token, status, remembered } = decision;
    // 'ok', 'network_error' or 'tls_error' — proceed with cached credentials.
    // configure() validates the host again and throws rather than build a
    // client for a bad one; that must not take whenReady down.
    try {
        uploader.configure(serverUrl, token);
    } catch (err) {
        debugLog(`[startup] Not resuming, server URL rejected: ${err.message}`);
        showLogin();
        return;
    }
    connected = true;
    startWatching();
    initMigrationQueue();
    showMigrationTool();

    if (remembered === false) {
        new Notification({ title: 'Quework Desktop', body: NOT_REMEMBERED }).show();
    }

    // The token may be fine, so this is not a reason to sign out — but
    // nothing will upload, and the user should hear why now rather than from
    // a column of failed files.
    if (status === 'tls_error') {
        updateTrayMenu('error');
        new Notification({
            title: 'Quework Desktop',
            body: uploader.describeCertificateError(new URL(serverUrl).host),
        }).show();
    }
});

app.on('window-all-closed', (e) => {
    e.preventDefault();
});

app.on('activate', () => {
    showMigrationTool();
});

app.on('before-quit', () => {
    saveWatchSnapshot();
    if (migrationQueue) {
        migrationQueue.flushSave();
    }
});

// ─── Tray ─────────────────────────────────────────────────────────

function loadTrayIcon(lightTaskbar, alert) {
    try {
        return nativeImage.createFromPath(path.join(__dirname, '..', 'assets', trayIconFile(lightTaskbar, alert)));
    } catch {
        return nativeImage.createEmpty();
    }
}

// Starts with the white ring (a dark taskbar, the Windows default), then
// switches if the taskbar turns out to be light, and again whenever the
// system theme changes or the attention dot comes or goes. Only the newest
// check may set the image.
let trayIconCheck = 0;
function refreshTrayIcon() {
    const check = ++trayIconCheck;
    const alert = trayAlert;
    isTaskbarLight({ platform: process.platform, execFile, nativeTheme })
        .then((light) => {
            if (tray && check === trayIconCheck) tray.setImage(loadTrayIcon(light, alert));
        })
        .catch(() => {});
}

function createTray() {
    tray = new Tray(loadTrayIcon(false, false));
    refreshTrayIcon();
    nativeTheme.on('updated', refreshTrayIcon);
    tray.setToolTip('Quework Desktop');
    updateTrayMenu('disconnected');
    // Left-click: the flyout. Right-click: the plain menu, for keyboard and
    // screen-reader users and as the way in if the flyout ever fails.
    tray.on('click', () => toggleFlyout());
    tray.on('double-click', () => showMigrationTool());
    tray.on('right-click', () => {
        if (trayMenu) tray.popUpContextMenu(trayMenu);
    });
}

function toggleFlyout() {
    try {
        if (!flyout) {
            flyout = createFlyout({
                BrowserWindow,
                screen,
                getTrayBounds: () => (tray ? tray.getBounds() : null),
                preload: path.join(__dirname, 'preload-flyout.js'),
                html: path.join(__dirname, 'renderer', 'flyout.html'),
            });
        }
        const result = flyout.toggle();
        if (result === 'shown') {
            flyoutOpenCount++;
            flyout.send('flyout:state', currentTrayState());
        }
    } catch (err) {
        // The right-click menu still works; say so rather than do nothing.
        debugLog(`[tray] Flyout failed: ${err.message}`);
        if (trayMenu && tray) tray.popUpContextMenu(trayMenu);
    }
}

// The newest failed file's error, for the flyout's "Last error" line.
function lastQueueError() {
    if (!migrationQueue) return null;
    const failed = (migrationQueue.files || []).filter(f => f.status === 'failed' && f.error);
    return failed.length ? failed[failed.length - 1].error : null;
}

function serverHost() {
    try {
        const url = auth.getServerUrl();
        return url ? new URL(url).host : null;
    } catch {
        return null;
    }
}

function currentAutoLaunch() {
    try {
        return autoLaunchState(app.getLoginItemSettings());
    } catch {
        return null;
    }
}

function currentTrayState() {
    const stats = migrationQueue ? { ...migrationQueue.getStats(), lastError: lastQueueError() } : null;
    const history = migrationQueue && Array.isArray(migrationQueue.history) ? migrationQueue.history.slice(0, 5) : [];
    const state = buildTrayState({
        version: app.getVersion(),
        serverHost: trayStatus === 'disconnected' ? null : serverHost(),
        connection: trayStatus,
        watchPath: watcher.getWatchPath(),
        waitingConfirm: waitingFiles().length,
        directUploads,
        queue: stats,
        update: updates ? { downloadedVersion: updates.downloadedVersion, checking: updates.checking } : null,
        recent: [...history, ...recentDirect],
        autoLaunch: currentAutoLaunch(),
        now: Date.now(),
    });
    return { ...state, openCount: flyoutOpenCount };
}

function updateTrayMenu(status) {
    trayStatus = status;
    refreshTray();
}

// Rebuilds the right-click menu, the tooltip, the attention dot and the open
// flyout from one state. Never throws: a broken tray must not take the
// queue or an upload handler with it.
function refreshTray() {
    try {
        const state = currentTrayState();
        trayMenu = Menu.buildFromTemplate(nativeMenuTemplate(state, trayMenuActions));
        if (tray) {
            tray.setToolTip(trayTooltip(state));
            if (state.attention !== trayAlert) {
                trayAlert = state.attention;
                refreshTrayIcon();
            }
        }
        if (flyout && flyout.isVisible()) flyout.send('flyout:state', state);
    } catch (err) {
        debugLog(`[tray] Could not refresh: ${err.message}`);
    }
}

// Queue progress fires per file and per status change; the tray only needs
// to catch up a few times a second.
function refreshTraySoon() {
    if (trayRefreshTimer) return;
    trayRefreshTimer = setTimeout(() => {
        trayRefreshTimer = null;
        refreshTray();
    }, 250);
}

async function signOut() {
    connected = false;
    watcher.stop();
    await auth.clearToken();
    endSession();
}

// Everything but the stored token, which the caller has dealt with.
function endSession() {
    connected = false;
    watcher.stop();
    uploader.reset();
    if (signInPrefill) signInPrefill.notice = null;
    // Files may land while signed out, and "seen" does not move then: the
    // first watch after the next sign-in compares the folder with it again.
    existingOffered = false;
    updateTrayMenu('disconnected');

    if (migrationWindow && !migrationWindow.isDestroyed()) {
        migrationWindow.webContents.send('migration:auth-changed', false);
    }

    showLogin({ refresh: true });
}

// Quitting drops the files waiting in the confirm window (they are only in
// memory), so ask first. The files themselves stay in the folder.
async function quitApp() {
    const n = waitingFiles().length;
    if (n === 0) {
        app.quit();
        return;
    }
    if (quitPromptOpen) return;
    quitPromptOpen = true;
    const offeredAgain = watcher.getMoveAfterUpload();
    const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['Cancel', 'Quit anyway'],
        defaultId: 0,
        cancelId: 0,
        title: 'Quit Quework Desktop?',
        message: `${n} ${n === 1 ? 'file has' : 'files have'} not been uploaded yet.`,
        detail: offeredAgain
            ? 'They stay in your watch folder, and Quework Desktop offers them again the next time it starts.'
            : 'They stay in your watch folder, but Quework Desktop will not ask about them again. '
                + 'Upload them from File Upload, or turn on "Move files to Uploaded" in Settings.',
    }).finally(() => { quitPromptOpen = false; });
    if (response === 1) app.quit();
}

// Every tray action, by name: the right-click menu's items and the flyout's
// buttons both go through this one list. The flyout can ask for nothing else.
const trayActions = {
    'open-flyout': () => toggleFlyout(),
    'upload-files': () => showMigrationTool(),
    'open-folder': () => {
        const p = watcher.getWatchPath();
        if (p) shell.openPath(p);
    },
    'review-waiting': () => showConfirmUpload(),
    'retry-failed': () => { if (migrationQueue) migrationQueue.retryAllFailed(); },
    'show-failed': () => showMigrationTool({ showFailed: true }),
    'show-queue': () => showMigrationTool(),
    'resume-queue': () => { if (migrationQueue) migrationQueue.start(); refreshTray(); },
    'settings': () => showSettings(),
    'check-updates': () => { if (updates) checkForUpdatesNow(); },
    'restart-update': () => { if (updates) restartToUpdate(); },
    'toggle-auto-launch': () => {
        const state = currentAutoLaunch();
        app.setLoginItemSettings(autoLaunchSettingsFor(!(state && state.on), process.execPath));
        refreshTray();
    },
    'open-debug-log': () => shell.openPath(path.join(app.getPath('userData'), 'debug.log')),
    'sign-in': () => showLogin(),
    'sign-out': () => signOut(),
    'quit': () => quitApp(),
};

// Some actions are async (sign out, quit): their failures go to the debug
// log rather than become unhandled rejections.
function runTrayAction(name) {
    try {
        Promise.resolve(trayActions[name]()).catch(err => debugLog(`[tray] ${name} failed: ${err.message}`));
    } catch (err) {
        debugLog(`[tray] ${name} failed: ${err.message}`);
    }
}
const trayMenuActions = Object.fromEntries(Object.keys(trayActions).map(name => [name, () => runTrayAction(name)]));

// The flyout's page, and only it, may call these.
ipcMain.handle('flyout:get-state', (event) => {
    if (!flyout || !flyout.isOwnSender(event.sender)) return null;
    return currentTrayState();
});

ipcMain.handle('flyout:action', (event, name) => {
    if (!flyout || !flyout.isOwnSender(event.sender)) return { ok: false };
    if (name === 'close') {
        flyout.hide();
        return { ok: true };
    }
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(trayActions, name) || name === 'open-flyout') {
        return { ok: false };
    }
    // A window the action opens takes the focus anyway; hide first so the
    // flyout never sits over a dialog. Settings changes keep it open.
    if (name !== 'toggle-auto-launch' && name !== 'retry-failed' && name !== 'resume-queue' && name !== 'check-updates') {
        flyout.hide();
    }
    try {
        runTrayAction(name);
    } catch (err) {
        debugLog(`[tray] Action ${name} failed: ${err.message}`);
    }
    return { ok: true };
});

ipcMain.on('flyout:height', (event, height) => {
    if (flyout && flyout.isOwnSender(event.sender)) flyout.setHeight(height);
});

// ─── Updates ──────────────────────────────────────────────────────
//
// See src/updater.js and ARCHITECTURE.md, "Releases and auto-update".
// Never throws: a failure here costs updates, not the tray or the queue.

function startUpdates() {
    try {
        if (!gotLock) return;
        if (!app.isPackaged) {
            debugLog('[updater] Unpackaged build; automatic updates are off');
            return;
        }

        const version = app.getVersion();
        let lastLaunched;
        try {
            lastLaunched = appStore.get('lastLaunchedVersion');
            appStore.set('lastLaunchedVersion', version);
        } catch (err) {
            // Unknown counts as a first launch: the quieter choice.
            debugLog(`[updater] Could not read or record lastLaunchedVersion: ${err.message}`);
        }
        const firstLaunchOfVersion = isFirstLaunchOfVersion(lastLaunched, version);

        // Loading electron-updater (and building its updater) costs around
        // 100 ms. Not here: on the next turn of the event loop, so it never
        // sits between the tray and the stored-host check.
        setImmediate(() => loadUpdates(version, firstLaunchOfVersion));
    } catch (err) {
        debugLog(`[updater] Not started: ${err.message}`);
    }
}

function loadUpdates(version, firstLaunchOfVersion) {
    try {
        const { autoUpdater } = require('electron-updater');
        updates = createUpdateController({
            updater: autoUpdater,
            getRestartState: () => ({
                queue: migrationQueue,
                unconfirmedFiles: waitingFiles().length,
                directUploads,
            }),
            onChange: () => { if (tray) refreshTray(); },
            notify: body => new Notification({ title: 'Quework Desktop', body }).show(),
            // Looked up at call time, not captured, so tests can watch them.
            timers: {
                setTimeout: (fn, ms) => setTimeout(fn, ms),
                setInterval: (fn, ms) => setInterval(fn, ms),
            },
        });
        updates.start({ firstLaunchOfVersion });
        debugLog(`[updater] Started for ${version}`);
        if (tray) refreshTray();
    } catch (err) {
        updates = null;
        debugLog(`[updater] Not started: ${err.message}`);
    }
}

async function checkForUpdatesNow() {
    try {
        const outcome = await updates.check('manual');
        if (outcome.skipped) return;
        const offered = outcome.ok && outcome.result && outcome.result.isUpdateAvailable
            ? outcome.result.updateInfo.version : null;
        let body;
        if (!outcome.ok) {
            body = 'Could not check for updates. Details are in debug.log; the app will try again later.';
        } else if (offered && offered === updates.downloadedVersion) {
            body = `Quework Desktop ${offered} is ready. Choose "Restart to update" in the Quework tray panel, or quit to install it.`;
        } else if (offered) {
            body = `Downloading Quework Desktop ${offered} in the background.`;
        } else {
            body = `Quework Desktop ${app.getVersion()} is up to date.`;
        }
        new Notification({ title: 'Quework Desktop', body }).show();
    } catch (err) {
        debugLog(`[updater] Manual check failed: ${err.message}`);
    }
}

function restartToUpdate() {
    try {
        const result = updates.restartToUpdate();
        if (result.ok) return;
        if (result.noUpdate) {
            // The menu was built while an update was ready, and a check since
            // withdrew it (src/update-policy.js decideAfterCheck). Nothing is
            // in flight to wait for; say what happened instead.
            if (tray) refreshTray();
            dialog.showMessageBox({
                type: 'info',
                buttons: ['OK'],
                title: 'Update no longer available',
                message: 'This update was withdrawn and will not be installed.',
                detail: `Quework Desktop ${app.getVersion()} keeps running. `
                    + 'A newer update installs the same way once it is ready.',
            }).catch(err => debugLog(`[updater] Dialog failed: ${err.message}`));
            return;
        }
        dialog.showMessageBox({
            type: 'info',
            buttons: ['OK'],
            title: 'Update not installed yet',
            message: 'Quework Desktop will not restart while files are uploading or waiting.',
            detail: `Right now: ${result.reasons.join('; ')}.\n\n`
                + 'The update stays ready. Choose Restart to Update again once these are done, '
                + 'or it installs the next time you quit Quework Desktop.',
        }).catch(err => debugLog(`[updater] Dialog failed: ${err.message}`));
    } catch (err) {
        debugLog(`[updater] Restart to update failed: ${err.message}`);
    }
}

// ─── Windows ──────────────────────────────────────────────────────

function createWindow(htmlFile, opts = {}) {
    const win = new BrowserWindow({
        width: opts.width || 480,
        height: opts.height || 400,
        resizable: opts.resizable ?? false,
        maximizable: false,
        minimizable: opts.minimizable ?? true,
        icon: path.join(__dirname, '..', 'assets', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
        },
        ...opts,
    });

    win.setMenuBarVisibility(false);
    win.loadFile(path.join(__dirname, 'renderer', htmlFile));
    return win;
}

// refresh: an open sign-in window starts over with the current address.
function showLogin({ refresh = false } = {}) {
    if (loginWindow && !loginWindow.isDestroyed()) {
        if (refresh) loginWindow.webContents.send('sign-in-refresh');
        loginWindow.focus();
        return;
    }
    loginWindow = createWindow('login.html', { width: 420, height: 520 });
    loginWindow.on('closed', () => {
        loginWindow = null;
        signInPrefill = null;
    });
}

function showSettings() {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.focus();
        return;
    }
    settingsWindow = createWindow('settings.html', { width: 520, height: 720, resizable: true, minHeight: 600 });
    settingsWindow.on('closed', () => { settingsWindow = null; });
}

function showConfirmUpload() {
    if (pendingFiles.length === 0) return;

    if (confirmWindow && !confirmWindow.isDestroyed()) {
        // Window already open — tell it to refresh its current file
        confirmWindow.webContents.send('queue-updated', {
            total: pendingFiles.length,
            current: pendingFiles[0],
        });
        confirmWindow.focus();
        return;
    }

    confirmWindow = createWindow('confirm-upload.html', {
        width: 540,
        height: 580,
        minimizable: false,
    });

    confirmWindow.webContents.on('did-finish-load', () => {
        confirmWindow.webContents.send('queue-updated', {
            total: pendingFiles.length,
            current: pendingFiles[0],
        });
    });

    confirmWindow.on('closed', () => {
        confirmWindow = null;
        dropUploadedEntries();
    });
}

// Closing the confirm window after an upload (X instead of Next / Done)
// leaves that file at the head of the list: it is filed, so let it go.
function dropUploadedEntries() {
    const before = pendingFiles.length;
    for (let i = pendingFiles.length - 1; i >= 0; i--) {
        if (pendingFiles[i].uploaded) pendingFiles.splice(i, 1);
    }
    if (pendingFiles.length !== before) refreshTray();
}

function showMigrationTool({ showFailed = false } = {}) {

    if (migrationWindow && !migrationWindow.isDestroyed()) {
        if (showFailed) migrationWindow.webContents.send('migration:show-failed');
        if (migrationWindow.isMinimized && migrationWindow.isMinimized()) migrationWindow.restore();
        migrationWindow.focus();
        return;
    }

    migrationWindow = new BrowserWindow({
        width: 900,
        height: 700,
        minWidth: 700,
        minHeight: 400,
        maxHeight: 900,
        title: 'Quework — File Upload',
        icon: path.join(__dirname, '..', 'assets', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload-migration.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });

    migrationWindow.setMenuBarVisibility(false);
    migrationWindow.loadFile(path.join(__dirname, 'renderer', 'migration.html'));
    if (showFailed) {
        const win = migrationWindow;
        win.webContents.on('did-finish-load', () => {
            if (!win.isDestroyed()) win.webContents.send('migration:show-failed');
        });
    }
    migrationWindow.on('close', () => {
        if (!appStore.get('hasClosedUploadWindow')) {
            appStore.set('hasClosedUploadWindow', true);
            new Notification({
                title: 'Quework Desktop',
                body: 'The app is still running in the system tray. Click the Quework icon there to see uploads and options.',
            }).show();
        }
    });
    migrationWindow.on('closed', () => { migrationWindow = null; });
}

// ─── File Queue ───────────────────────────────────────────────────

// existing: the file was already in the folder when watching started (it
// landed while the app was closed). Those wait quietly; startWatching()
// says how many once the scan is done, rather than a window per file.
// Returns false when the file is already waiting.
function enqueueFile(fileInfo, { existing = false } = {}) {
    // A file already waiting is not listed twice. One that was just uploaded
    // does not count: a scanner that reuses its file name may write the next
    // page to the same path.
    if (pendingFiles.some(f => f.filePath === fileInfo.filePath && !f.uploaded)) return false;
    pendingFiles.push(fileInfo);
    console.log(`[queue] Added: ${fileInfo.fileName} (${pendingFiles.length} pending)`);
    updateTrayMenu('watching');
    if (!existing) {
        showConfirmUpload();
    } else if (confirmWindow && !confirmWindow.isDestroyed()) {
        // Quietly, but an open confirm window must know there is more ("Done").
        confirmWindow.webContents.send('queue-updated', {
            total: pendingFiles.length,
            current: pendingFiles[0],
        });
    }
    return true;
}

function initMigrationQueue() {
    if (migrationQueue) return; // already initialized

    const uploadFn = createMigrationUploadFn(uploader);

    migrationQueue = new MigrationQueue({
        uploadFn,
        concurrency: 1,
        maxRetries: 5,
        onProgress: (stats) => {
            if (migrationWindow && !migrationWindow.isDestroyed()) {
                migrationWindow.webContents.send('migration:progress', stats);
            }
            refreshTraySoon();
        },
        onFileUpdate: (file) => {
            if (migrationWindow && !migrationWindow.isDestroyed()) {
                migrationWindow.webContents.send('migration:file-update', file);
            }
        },
        onComplete: (stats) => {
            if (stats.completed === 0 && stats.skipped === 0) return;
            new Notification({
                title: 'Quework — Upload Complete',
                body: `${stats.completed} files uploaded, ${stats.skipped} skipped, ${stats.failed} failed.`,
            }).show();
        },
    });

    registerMigrationIPC(migrationQueue, () => migrationWindow, uploader);
    migrationQueue.autoResume();

    // Network reconnection: auto-retry failed files when connection is restored.
    // retryFailedIfOnline never rejects — see src/reconnect.js.
    setInterval(() => retryFailedIfOnline(migrationQueue, uploader), 30000);
}

function dequeueFile() {
    pendingFiles.shift();
    console.log(`[queue] Remaining: ${pendingFiles.length}`);
    updateTrayMenu('watching');

    if (pendingFiles.length > 0) {
        // Show next file
        if (confirmWindow && !confirmWindow.isDestroyed()) {
            confirmWindow.webContents.send('queue-updated', {
                total: pendingFiles.length,
                current: pendingFiles[0],
            });
        }
    } else {
        // All done — close window
        if (confirmWindow && !confirmWindow.isDestroyed()) {
            confirmWindow.close();
        }
    }
}

// ─── File Watching ────────────────────────────────────────────────

function startWatching() {
    const watchPath = watcher.getWatchPath();
    if (!watchPath) {
        updateTrayMenu('disconnected');
        return;
    }

    // Files that landed while the app was closed are offered once per run
    // (the first watch after launch, which may follow a sign-in), and only
    // with "Move to Uploaded" on: see watcher.arrivedWhileClosed(). A
    // Settings > Save restart never offers old files again.
    const includeExisting = !existingOffered && watcher.getMoveAfterUpload();
    existingOffered = true;
    const snapshot = includeExisting ? watcher.loadWatchSnapshot() : null;
    watcher.start((fileInfo, meta) => enqueueFile(fileInfo, meta), {
        includeExisting,
        offerExisting: snapshot ? (filePath, stats) => watcher.arrivedWhileClosed(filePath, stats, snapshot) : null,
        onReady: (existingCount) => {
            saveWatchSnapshot();
            if (existingCount > 0) notifyExistingFiles(existingCount);
        },
    });

    if (!watchSnapshotTimer) {
        watchSnapshotTimer = setInterval(saveWatchSnapshot, 5 * 60 * 1000);
        if (watchSnapshotTimer.unref) watchSnapshotTimer.unref();
    }

    updateTrayMenu('watching');
}

// What the next start compares against. Only while watching: a signed-out
// run must not move "seen" past files it never looked at. Never throws.
function saveWatchSnapshot() {
    if (!existingOffered || trayStatus === 'disconnected') return;
    try {
        watcher.saveWatchSnapshot(waitingFiles().map(f => f.filePath));
    } catch (err) {
        debugLog(`[watcher] Could not save snapshot: ${err.message}`);
    }
}

function notifyExistingFiles(count) {
    const n = new Notification({
        title: 'Quework Desktop',
        body: `${count} ${count === 1 ? 'file is' : 'files are'} waiting in your watch folder. `
            + 'Click to upload, or open Quework in the tray.',
    });
    if (typeof n.on === 'function') n.on('click', () => showConfirmUpload());
    n.show();
}

// ─── IPC Handlers ─────────────────────────────────────────────────

// Login
ipcMain.handle('auth:login', async (_, { serverUrl, token }) => {
    try {
        // Before verifyTokenWith, not after: that call sends the token to the
        // host, so an unvalidated URL leaks it just as effectively as a
        // malicious protocol link would.
        const check = auth.validateServerUrl(serverUrl);
        if (!check.ok) {
            return { success: false, error: check.error };
        }
        const canonicalUrl = check.url;

        const verdict = await uploader.verifyTokenWith(canonicalUrl, token);
        if (!verdict.ok) {
            return { success: false, error: verdict.error || 'Invalid token. Check your token and server URL.' };
        }
        if (!(await confirmConnection(canonicalUrl))) {
            return { success: false, error: 'Not connected.' };
        }
        const { remembered } = await completeSignIn(canonicalUrl, token);

        if (migrationWindow && !migrationWindow.isDestroyed()) {
            migrationWindow.webContents.send('migration:auth-changed', true);
        }

        return { success: true, serverUrl: canonicalUrl, remembered };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Settings
ipcMain.handle('settings:get', async () => {
    return {
        serverUrl: await auth.getServerUrl(),
        watchPath: watcher.getWatchPath(),
        moveAfterUpload: watcher.getMoveAfterUpload(),
        hasToken: !!(await auth.getToken()),
    };
});

ipcMain.handle('settings:save', async (_, { watchPath, moveAfterUpload }) => {
    try {
        watcher.setWatchPath(watchPath);
        watcher.setMoveAfterUpload(moveAfterUpload);
        watcher.stop();
        startWatching();
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

ipcMain.handle('auth:sign-out', async () => {
    await signOut();
    return { success: true };
});

ipcMain.handle('settings:show-login', async () => {
    showLogin();
});

// {on, disabledElsewhere}: whether Windows will really start the app, which
// openAtLogin alone does not say (src/auto-launch.js, autoLaunchState).
ipcMain.handle('settings:get-auto-launch', async () => {
    return autoLaunchState(app.getLoginItemSettings());
});

ipcMain.handle('settings:set-auto-launch', async (_event, enabled) => {
    // Explicit path so enabling always records the running executable,
    // rather than whatever process.execPath defaulted to at the time.
    app.setLoginItemSettings(autoLaunchSettingsFor(enabled === true, process.execPath));
    refreshTray();
    return { success: true };
});

ipcMain.handle('settings:browse-folder', async () => {
    const result = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory'],
        title: 'Select Watch Folder',
        defaultPath: watcher.getWatchPath(),
    });
    if (result.canceled) return null;
    return result.filePaths[0];
});

// Clients
ipcMain.handle('clients:search', async (_, query) => {
    try {
        return await uploader.searchClients(query);
    } catch (err) {
        console.error('Search error:', err.message);
        return { error: err.message };
    }
});

// Folders for a client
ipcMain.handle('clients:folders', async (_, clientId, parentId) => {
    try {
        return await uploader.fetchFolders(clientId, parentId);
    } catch (err) {
        console.error('Folder fetch error:', err.message);
        return { folders: [], breadcrumb: [], parent_id: null };
    }
});

// Upload
ipcMain.handle('upload:file', async (_, { filePath, clientId, folderPath, filename, clientName }) => {
    directUploads++;
    try {
        updateTrayMenu('uploading');
        const result = await uploader.uploadFile(filePath, clientId, folderPath, filename);
        updateTrayMenu('watching');

        if (watcher.getMoveAfterUpload()) {
            watcher.moveToUploaded(filePath);
        }
        const entry = pendingFiles.find(f => f.filePath === filePath && !f.uploaded);
        if (entry) entry.uploaded = true;
        // The window was closed while this upload ran: nothing will move on from it.
        if (!confirmWindow) dropUploadedEntries();

        // Display only (the flyout's Recent uploads): never sent anywhere.
        recentDirect.unshift({
            filename: String(result.filename || filename || path.basename(filePath)).slice(0, 255),
            clientName: typeof clientName === 'string' ? clientName.slice(0, 200) : '',
            uploadedAt: Date.now(),
        });
        recentDirect.length = Math.min(recentDirect.length, 5);
        refreshTray();

        new Notification({
            title: 'Quework — Upload Complete',
            body: `${result.filename} uploaded successfully.`,
        }).show();

        return { success: true, ...result };
    } catch (err) {
        updateTrayMenu('watching');
        return { success: false, error: err.message };
    } finally {
        directUploads--;
        refreshTray();
    }
});

// Cancel file (move to Cancelled/ and dequeue)
ipcMain.handle('upload:cancel', async (_, { filePath }) => {
    try {
        watcher.moveToCancelled(filePath);
        dequeueFile();
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Next file in queue (after upload success or skip)
ipcMain.handle('queue:next', async () => {
    dequeueFile();
    return { remaining: pendingFiles.length };
});

// Get current queue state
ipcMain.handle('queue:state', async () => {
    return {
        total: pendingFiles.length,
        current: pendingFiles[0] || null,
    };
});

// The address the sign-in window starts with.
ipcMain.handle('auth:get-sign-in-url', async () => (signInPrefill ? signInPrefill.url : auth.getServerUrl()));

// The stored server URL (the File Upload window's links)
ipcMain.handle('get-server-url', async () => {
    return auth.getServerUrl();
});

// Why the sign-in window opened, if there is a reason to show.
ipcMain.handle('auth:get-startup-notice', async () => (signInPrefill && signInPrefill.notice) || startupNotice);

// Browser sign-in handoff. This used to be a general "open any URL the
// renderer asks for" channel; it has only ever had one caller, so narrow it
// to that caller and put the server URL through the same allowlist as the
// persisted host.
ipcMain.handle('auth:open-browser-sign-in', async (_event, serverUrl) => {
    const result = auth.validateServerUrl(serverUrl);
    if (!result.ok) return { success: false, error: result.error };
    shell.openExternal(`${result.url}/desktop/authorize?state=${signInRequests.start(result.url)}`);
    return { success: true };
});
