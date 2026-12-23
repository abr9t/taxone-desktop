const crypto = require('crypto');

// ─── Browser sign-in requests ─────────────────────────────────────
//
// "Sign in with Browser" makes a random code and sends it to the web app as
// `state`; the web app hands it back in the auth link. The link is used only
// if it carries the code of the request this app is waiting for, and names
// the same server. The code lives in memory only: it is never stored or
// logged, so a restart ends the request.

const LIFETIME_MS = 15 * 60 * 1000;

function sameCode(a, b) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * @param {{now?: () => number}} [opts]
 */
function createSignInRequests({ now = Date.now } = {}) {
    let current = null; // { code, serverUrl, expiresAt }

    return {
        /**
         * The code for a sign-in at `serverUrl` (canonical form). Clicking
         * the button again for the same server keeps the code, so a browser
         * tab that is already open still works; another server replaces it.
         * @returns {string}
         */
        start(serverUrl) {
            if (!current || current.serverUrl !== serverUrl || now() >= current.expiresAt) {
                current = { code: crypto.randomBytes(32).toString('base64url'), serverUrl, expiresAt: 0 };
            }
            current.expiresAt = now() + LIFETIME_MS;
            return current.code;
        },

        /**
         * Checks a link's code and server, and uses the request up when they
         * match. A link that does not match leaves the request alone, so it
         * cannot cancel a sign-in that is under way.
         * @returns {{ok: true} | {ok: false, reason: 'none'|'expired'|'code'|'server'}}
         */
        use(code, serverUrl) {
            if (!current) return { ok: false, reason: 'none' };
            if (now() >= current.expiresAt) {
                current = null;
                return { ok: false, reason: 'expired' };
            }
            if (typeof code !== 'string' || !sameCode(code, current.code)) return { ok: false, reason: 'code' };
            if (serverUrl !== current.serverUrl) return { ok: false, reason: 'server' };
            current = null;
            return { ok: true };
        },

        /** Ends the request, e.g. once the user signed in another way. */
        clear() {
            current = null;
        },
    };
}

const MAX_FIRM_NAME = 80;

/**
 * A firm name from a link, made safe to show in a dialog: control, format
 * (which includes text-direction) and line-break characters out, one line,
 * at most 80 characters.
 * @param {unknown} value
 * @returns {string} '' when there is nothing to show
 */
function cleanFirmName(value) {
    if (typeof value !== 'string') return '';
    const text = value.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
    const chars = Array.from(text);
    return chars.length > MAX_FIRM_NAME ? `${chars.slice(0, MAX_FIRM_NAME - 1).join('').trimEnd()}…` : text;
}

module.exports = { createSignInRequests, cleanFirmName, LIFETIME_MS };
