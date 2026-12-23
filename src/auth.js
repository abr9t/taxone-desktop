const path = require('path');
const Store = require('electron-store');
const { debugError, debugLog } = require('./debug-log');

const store = new Store({ name: 'taxone-settings' });

// Tripwire for the userData pin in main.js. The Store above has already
// resolved its directory: if the pin did not run first, it resolved to the
// productName-derived folder, this install looks brand new, and there is
// nothing for migrateLegacyHost() below to find. The symptom is
// indistinguishable from a fresh install, so it has to announce itself.
const EXPECTED_USER_DATA_DIR = 'TaxOne Desktop';

// Only the lookup goes in the try — it legitimately fails when this module is
// required outside Electron, as the unit tests do. The comparison stays
// outside it: a bug in the check itself must not be swallowed by the same
// catch that tolerates a missing runtime.
let actualUserDataDir = null;
let runningPackaged = true;
try {
    const { app } = require('electron');
    actualUserDataDir = app.getPath('userData');
    runningPackaged = app.isPackaged;
} catch {
    // Not running under Electron (unit tests) — nothing to check.
}

if (actualUserDataDir !== null && path.basename(actualUserDataDir) !== EXPECTED_USER_DATA_DIR) {
    const message = `[auth] userData resolved to "${actualUserDataDir}" but must be pinned `
        + `to "${EXPECTED_USER_DATA_DIR}" — every existing install's settings and upload `
        + "queue live there. Check that main.js calls app.setPath('userData', ...) before "
        + 'it requires this module.';

    if (!runningPackaged) {
        // Unpackaged: fail at the desk of whoever changed the require order,
        // while it is still cheap.
        throw new Error(message);
    }
    // Packaged: never throw — a user's app has to start. But debugError puts
    // it in debug.log as well as on stderr, so a bypass that reaches a real
    // install leaves a record instead of just an empty-looking config.
    debugError(message);
}

const SERVICE_NAME = 'TaxOneDesktop';
const ACCOUNT_NAME = 'api-token';

let keytar = null;

// Where the token is kept, in order:
//   1. the OS keychain (keytar);
//   2. if the keychain does not work on this PC, the settings file, encrypted
//      with a key Windows holds for this user (Electron's safeStorage);
//   3. if that does not work either, memory: the user signs in again after a
//      restart, and is told so.
// The token is never written to disk unencrypted.
try {
    keytar = require('keytar');
} catch (err) {
    debugLog(`[auth] The OS keychain is not available: ${err.message}`);
}

// Written by versions before 1.6.0 beside the keychain copy, and always the
// newest one they had. migrateStoredToken() moves it at startup.
const LEGACY_TOKEN = '_token';
const ENCRYPTED_TOKEN = '_tokenEncrypted';

const KEYCHAIN_RETRY_MS = 500;

// Case 3 above.
let memoryToken = null;

// Null when the OS cannot encrypt for us. Linux's basic_text backend uses a
// fixed key, so it does not count.
async function encryption() {
    try {
        const { safeStorage } = require('electron');
        if (!(await safeStorage.isAsyncEncryptionAvailable())) return null;
        if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return null;
        return safeStorage;
    } catch (err) {
        debugLog(`[auth] Encrypted storage is not available: ${err.message}`);
        return null;
    }
}

// Set when the keychain still holds a token that must not be used: one
// clearToken() could not delete (after a rejected host it may already have
// been sent there), or an older one that saveToken() could not replace. While
// this is set getToken() does not read the keychain at all. Removed only once
// saveToken() has put a new token in the keychain, so the revoked one can
// never be read back.
const KEYCHAIN_REVOKED = '_keychainTokenRevoked';

// The same revocation, for this run, in memory — so it holds even when the
// store refuses the flag write. Without it, a failed keychain delete plus a
// failed flag write would leave getToken() reading the revoked token back.
let keychainRevokedThisRun = false;

function keychainRevoked() {
    return keychainRevokedThisRun || !!store.get(KEYCHAIN_REVOKED);
}

// True when the last getToken() found a saved token it could not read, as
// opposed to none.
let unreadable = false;

function savedSignInUnreadable() {
    return unreadable;
}

async function getToken() {
    unreadable = false;
    if (memoryToken) return memoryToken;

    // Still there only if migrateStoredToken() has not run or could not
    // finish; it is newer than anything in the keychain (see LEGACY_TOKEN).
    const legacy = store.get(LEGACY_TOKEN, null);
    if (legacy) return legacy;

    if (keytar && !keychainRevoked()) {
        const token = await readKeychain();
        if (token) return token;
    }
    return readEncryptedToken();
}

// A read can fail while Windows is still starting up, so try twice.
async function readKeychain() {
    for (const last of [false, true]) {
        try {
            return await keytar.getPassword(SERVICE_NAME, ACCOUNT_NAME);
        } catch (err) {
            debugLog(`[auth] Could not read the keychain: ${err.message}`);
            if (last) unreadable = true;
            else await new Promise(resolve => setTimeout(resolve, KEYCHAIN_RETRY_MS));
        }
    }
    return null;
}

async function readEncryptedToken() {
    const stored = store.get(ENCRYPTED_TOKEN, null);
    if (!stored) return null;
    const safeStorage = await encryption();
    if (!safeStorage) {
        unreadable = true;
        return null;
    }
    try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(stored, 'base64'));
        return result || null;
    } catch (err) {
        debugLog(`[auth] Could not decrypt the stored token: ${err.message}`);
        unreadable = true;
        return null;
    }
}

async function writeToKeychain(token) {
    if (!keytar) return false;
    try {
        await keytar.setPassword(SERVICE_NAME, ACCOUNT_NAME, token);
        // Read it back: only a copy that is really there may replace another.
        if (await keytar.getPassword(SERVICE_NAME, ACCOUNT_NAME) === token) return true;
        debugLog('[auth] The keychain did not return the token that was just saved');
    } catch (err) {
        debugLog(`[auth] Could not save the token to the keychain: ${err.message}`);
    }
    return false;
}

async function encryptToken(token) {
    const safeStorage = await encryption();
    if (!safeStorage) return null;
    try {
        const encrypted = await safeStorage.encryptStringAsync(token);
        const { result } = await safeStorage.decryptStringAsync(encrypted);
        if (result === token) return encrypted.toString('base64');
        debugLog('[auth] The encrypted token did not decrypt to the same value');
    } catch (err) {
        debugLog(`[auth] Could not encrypt the token: ${err.message}`);
    }
    return null;
}

/**
 * Stores the token and removes every other copy. The unencrypted copy an
 * older version left goes last, so a failure on the way loses nothing.
 *
 * Throws if the settings file cannot be written. The keychain is marked "do
 * not read" before it is touched, so a file that is already locked fails
 * there with nothing changed. A failure further on can leave either token:
 * main.js forgets the old address first when the server changes.
 * @returns {Promise<{remembered: boolean}>} remembered is false when the
 *          token is only in memory, so the user signs in again after a restart
 */
async function saveToken(token) {
    store.set(KEYCHAIN_REVOKED, true);
    keychainRevokedThisRun = true;

    if (await writeToKeychain(token)) {
        store.delete(KEYCHAIN_REVOKED);
        keychainRevokedThisRun = false;
        store.delete(ENCRYPTED_TOKEN);
        store.delete(LEGACY_TOKEN);
        memoryToken = null;
        return { remembered: true };
    }

    // The keychain may still hold an older token, so it stays marked.
    const encrypted = await encryptToken(token);
    if (encrypted) {
        store.set(ENCRYPTED_TOKEN, encrypted);
    } else {
        store.delete(ENCRYPTED_TOKEN);
        debugLog('[auth] This PC cannot store the token safely; keeping it in memory until the app closes');
    }
    store.delete(LEGACY_TOKEN);
    memoryToken = encrypted ? null : token;
    return { remembered: !!encrypted };
}

/**
 * Moves the token an older version left in the settings file to where
 * saveToken() keeps it. Never throws: if it cannot finish, the token stays
 * readable where it is and the next launch tries again.
 * @returns {Promise<{remembered: boolean}>}
 */
async function migrateStoredToken() {
    try {
        const legacy = store.get(LEGACY_TOKEN, null);
        if (!legacy) return { remembered: true };
        const result = await saveToken(legacy);
        debugLog('[auth] Moved the saved sign-in to its new place');
        return result;
    } catch (err) {
        debugLog(`[auth] Could not move the saved sign-in, will try again at the next launch: ${err.message}`);
        return { remembered: true };
    }
}

async function clearToken() {
    memoryToken = null;
    // The copies in the settings file first: they are the ones this app can
    // always reach. try/finally so each removal is attempted even if another
    // throws.
    try {
        store.delete(LEGACY_TOKEN);
    } finally {
        try {
            store.delete(ENCRYPTED_TOKEN);
        } finally {
            try {
                // Without keytar this run cannot reach an entry that an
                // earlier run may have left, so mark it instead.
                if (!keytar) throw new Error('keytar is not available');
                await keytar.deletePassword(SERVICE_NAME, ACCOUNT_NAME);
            } catch (err) {
                revokeKeychainToken(err);
            }
        }
    }
}

function revokeKeychainToken(err) {
    keychainRevokedThisRun = true;
    debugLog(`[auth] Could not delete the keychain token (${err.message}); marked it revoked so it is never read again`);
    try {
        store.set(KEYCHAIN_REVOKED, true);
    } catch (flagErr) {
        // Still revoked for this run (above). After a restart the keychain
        // entry would be readable again — logged so that is on record.
        debugLog(`[auth] Could not persist the keychain revocation (${flagErr.message}); it holds for this run only`);
    }
}

function getServerUrl() {
    return store.get('serverUrl', '');
}

// One-time migration for existing installs persisted against the old
// taxone.cpa host. App updates never touch electron-store (it lives in
// userData, not the install dir), so without this an upgraded install
// keeps calling the old host until the user re-pairs.
//
// Scoped tightly on purpose: exact hostname match only (not a substring
// replace), run once via the _hostMigratedV1 guard, and hardcoded to the
// single firm currently deployed. This stops being universally correct
// once multi-tenant subdomains land, so it must not grow into a general
// rewrite — retire it before then.
const LEGACY_HOSTS = ['taxone.cpa', 'www.taxone.cpa'];
const MIGRATED_HOST = 'https://caputa.quework.app';

function migrateLegacyHost() {
    if (store.get('_hostMigratedV1')) return false;

    const current = store.get('serverUrl', '');
    let migrated = false;
    if (current) {
        try {
            const host = new URL(current).hostname.toLowerCase();
            if (LEGACY_HOSTS.includes(host)) {
                store.set('serverUrl', MIGRATED_HOST);
                migrated = true;
            }
        } catch {
            // Not a parseable URL — leave it untouched.
        }
    }

    store.set('_hostMigratedV1', true);
    return migrated;
}

// ─── Server URL validation ────────────────────────────────────────
//
// The single gate every serverUrl passes through before it is persisted.
//
// taxone-desktop:// is a protocol anyone can put behind a link, and the
// stored host is where the app sends its bearer token on the next launch —
// uploader.configure(serverUrl, token) runs unprompted from whenReady. So an
// unvalidated taxone-desktop://connect?url=https://evil.example is a
// one-click token exfiltration primitive, and the normalisation this
// replaces (force https, strip trailing slashes) did nothing to stop it.
//
// Allowlist, not denylist: a Quework server is https on a single-label
// subdomain of quework.app, full stop.
const QUEWORK_APEX = 'quework.app';
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function devHostsAllowed() {
    try {
        return !require('electron').app.isPackaged;
    } catch {
        return false; // Fail closed if we cannot tell.
    }
}

/**
 * @param {string} input
 * @param {{allowDevHosts?: boolean}} [opts]
 * @returns {{ok: true, url: string} | {ok: false, error: string}}
 *          On success, `url` is the canonical origin to store — callers must
 *          use it rather than the string they passed in.
 */
function validateServerUrl(input, opts = {}) {
    const allowDevHosts = opts.allowDevHosts !== undefined ? opts.allowDevHosts : devHostsAllowed();

    if (typeof input !== 'string' || !input.trim()) {
        return { ok: false, error: 'Enter your Quework URL.' };
    }

    let parsed;
    try {
        parsed = new URL(input.trim());
    } catch {
        return { ok: false, error: `Not a valid URL: ${input.trim()}` };
    }

    // Credentials in the authority exist only to make a hostile host look
    // like a trusted one: https://caputa.quework.app@evil.com is evil.com.
    // new URL() resolves that correctly on its own, but reject it outright
    // so nothing downstream reading the raw string can be fooled either.
    if (parsed.username || parsed.password) {
        return { ok: false, error: 'A Quework URL never contains a username or password.' };
    }

    const host = parsed.hostname.toLowerCase();
    const isDevHost = host === 'localhost' || host.endsWith('.test');

    // The canonicalisation below rebuilds the URL from the hostname alone, so
    // a port would be silently dropped — the allowlist would appear to accept
    // something it never looked at, and https://caputa.quework.app:8443 would
    // come back as the plain origin. Reject it instead, so the rule means
    // exactly what it says. A dev server is the one place a port is load
    // bearing, and it is preserved there.
    if (parsed.port !== '' && !isDevHost) {
        return { ok: false, error: `A Quework URL does not carry a port: ${parsed.host}` };
    }

    // Same rewrite as migrateLegacyHost(), for links and hand-typed URLs
    // rather than persisted settings. The result is a fixed constant, so
    // accepting either scheme here gives an attacker nothing.
    if (LEGACY_HOSTS.includes(host)) {
        return { ok: true, url: MIGRATED_HOST };
    }

    if (isDevHost) {
        if (!allowDevHosts) {
            return { ok: false, error: `Development servers are not allowed in a released build: ${host}` };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { ok: false, error: `Unsupported scheme: ${parsed.protocol}` };
        }
        return { ok: true, url: parsed.origin };
    }

    if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'A Quework URL must use https.' };
    }

    const labels = host.split('.');
    if (labels.length !== 3
        || `${labels[1]}.${labels[2]}` !== QUEWORK_APEX
        || !HOSTNAME_LABEL.test(labels[0])) {
        return { ok: false, error: `Not a Quework server: ${host}` };
    }

    return { ok: true, url: `https://${host}` };
}

function forgetServerUrl() {
    store.delete('serverUrl');
}

/**
 * Throws on an invalid URL. Callers that can put a message in front of the
 * user should call validateServerUrl() first and report result.error.
 * @returns {string} the canonical URL that was stored
 */
function saveServerUrl(url) {
    const result = validateServerUrl(url);
    if (!result.ok) throw new Error(result.error);
    store.set('serverUrl', result.url);
    return result.url;
}

// ─── Persisted host, checked on read ──────────────────────────────
//
// validateServerUrl() guards every write, but an install upgraded from v1.1.5
// can be carrying a host written before that gate existed — an unvalidated
// taxone-desktop://connect link was enough — and startup sends the bearer
// token there unprompted. main.js runs this once, after migrateLegacyHost()
// and before anything authenticated.
//
// A rejected host is cleared together with every copy of the token: it may already have been sent to that
// host, so it is no longer a secret worth keeping.

/**
 * @returns {Promise<{ok: true, url: string} | {ok: false, rejected: string, error: string}>}
 *          url is '' when nothing is stored, otherwise the canonical form,
 *          which is persisted if the stored string differed.
 */
async function enforcePersistedServerUrl() {
    const stored = store.get('serverUrl', '');
    if (stored === '' || stored === null || stored === undefined) return { ok: true, url: '' };

    const result = validateServerUrl(stored);
    if (result.ok) {
        if (result.url !== stored) {
            // Its own try: persisting the canonical form is tidying, not
            // validation. A store that refuses the write must not turn a
            // valid host into a failed check — resolveStartup() would stop
            // and open the sign-in window. Carry on with result.url; the next
            // launch tries the write again.
            try {
                store.set('serverUrl', result.url);
                debugLog(`[startup] Stored server URL canonicalised: ${stored} -> ${result.url}`);
            } catch (err) {
                debugLog(`[startup] Could not persist the canonical server URL (${err.message}); using ${result.url} for this launch`);
            }
        }
        return { ok: true, url: result.url };
    }

    // A rejection: the one case that removes anything. Each removal is
    // attempted even if another fails, and a failure is logged rather than
    // thrown — a throw would reach resolveStartup()'s "nothing was removed"
    // path and tell the user something untrue about a rejected host.
    const failures = [];
    try {
        store.delete('serverUrl');
    } catch (err) {
        failures.push(`host: ${err.message}`);
    }
    try {
        await clearToken();
    } catch (err) {
        failures.push(`token: ${err.message}`);
    }
    debugLog(`[startup] Stored server URL rejected; cleared it and the token: ${stored} (${result.error})`
        + (failures.length ? `. Removal incomplete — ${failures.join('; ')}` : ''));
    return { ok: false, rejected: String(stored), error: result.error };
}

module.exports = {
    getToken, saveToken, clearToken, migrateStoredToken, savedSignInUnreadable,
    getServerUrl, saveServerUrl, forgetServerUrl, validateServerUrl,
    migrateLegacyHost, enforcePersistedServerUrl,
};
