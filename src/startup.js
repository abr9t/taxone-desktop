const { debugLog } = require('./debug-log');

const SIGN_IN_ENDED = 'Your sign-in has ended. This happens when Quework Desktop has not been used '
    + 'for 90 days, or when the sign-in was removed in Quework. Sign in again to continue.';
const REFUSED = 'Quework is not accepting this sign-in at the moment. Open Quework in your browser to see '
    + "your firm's account status, or sign in again below.";
const UNREADABLE = 'Quework Desktop could not read your saved sign-in, so it has not connected. '
    + 'Nothing was removed. Restart the app to try again, or sign in below.';

/**
 * What the app does at launch, once the one-time migrations have run.
 * main.js acts on the answer; keeping the decision here lets it be tested
 * without an Electron runtime.
 *
 *   { action: 'login', notice? }
 *       Open the sign-in window and start nothing else: no API client, no
 *       watcher, no upload queue — so no autoResume and no 30s reconnect
 *       loop — until a sign-in stores a valid host again.
 *   { action: 'resume', serverUrl, token, status, remembered? }
 *       serverUrl has passed validation; status is verifyToken()'s answer
 *       ('ok', 'network_error' or 'tls_error'). remembered is false when the
 *       token could only be kept in memory (see saveToken in auth.js).
 *
 * The stored host is checked before the token is read, and nothing here
 * sends a request until it has passed.
 */
async function resolveStartup({ auth, uploader, log = debugLog }) {
    let host;
    try {
        host = await auth.enforcePersistedServerUrl();
    } catch (err) {
        // STOP, not DELETE. A store we cannot read is not a host we have
        // checked, so nothing is sent — but it is not a host we have rejected
        // either, and only a validateServerUrl() rejection may remove
        // anything. A settings file that is locked for a moment (antivirus, a
        // backup) must not sign the user out; the next launch reads it again.
        log(`[startup] Could not check the stored server URL; not resuming, nothing removed: ${err.message}`);
        return {
            action: 'login',
            notice: 'Quework Desktop could not read its saved settings, so it has not connected. '
                + 'Nothing was removed. Restart the app to try again, or sign in below.',
        };
    }

    if (!host.ok) {
        return {
            action: 'login',
            notice: `Your saved server address was not accepted — ${host.error}. `
                + 'It has been removed and you have been signed out to protect your account. '
                + "Sign in again with your firm's Quework URL.",
        };
    }

    const { remembered } = await auth.migrateStoredToken();
    const token = await auth.getToken();
    const signedOut = () => ({ action: 'login', ...(host.url && auth.savedSignInUnreadable() ? { notice: UNREADABLE } : {}) });
    if (!token || !host.url) return signedOut();

    const status = await uploader.verifyToken();
    if (status === 'host_rejected') return { action: 'login' };
    if (status === 'auth_error') return signedOut();
    if (status === 'sign_in_ended') return { action: 'login', notice: SIGN_IN_ENDED };
    if (status === 'refused') return { action: 'login', notice: REFUSED };

    return { action: 'resume', serverUrl: host.url, token, status, ...(remembered ? {} : { remembered }) };
}

module.exports = { resolveStartup };
