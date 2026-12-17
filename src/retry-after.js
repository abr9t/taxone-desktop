/**
 * How long to wait after a 429 (Batch DT3; taxone BACKLOG
 * #b-batchU-desktop-retry-after). The web app's throttle:desktop limiter
 * answers 429 with a Retry-After header, in seconds; RFC 9110 also allows an
 * HTTP date. Anything unreadable gets the default, and every answer is kept
 * between one second and five minutes, so a bad header can neither spin the
 * queue nor park it for hours.
 */
const DEFAULT_WAIT_MS = 30 * 1000;
const MIN_WAIT_MS = 1000;
const MAX_WAIT_MS = 5 * 60 * 1000;

/**
 * @param {unknown} header - the Retry-After value as received (string, number, array or missing)
 * @param {number} now - Date.now()
 * @returns {number} milliseconds to wait
 */
function retryAfterMs(header, now) {
    let value = Array.isArray(header) ? header[0] : header;
    if (typeof value === 'number') value = String(value);
    if (typeof value !== 'string' || value.trim() === '') return DEFAULT_WAIT_MS;
    value = value.trim();

    let ms;
    if (/^\d+$/.test(value)) {
        ms = parseInt(value, 10) * 1000;
    } else {
        // An HTTP date always has letters (the day and month names). Without
        // this, Date.parse would read "-5" or "1.5" as years.
        if (!/[a-z]/i.test(value)) return DEFAULT_WAIT_MS;
        const at = Date.parse(value);
        if (Number.isNaN(at)) return DEFAULT_WAIT_MS;
        ms = at - now;
    }
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
}

/**
 * The Retry-After header of an axios error, if it has one. axios lower-cases
 * header names; a plain object is read as-is, an AxiosHeaders through get().
 *
 * @param {object} err
 * @returns {unknown}
 */
function retryAfterHeader(err) {
    const headers = err && err.response && err.response.headers;
    if (!headers) return undefined;
    if (typeof headers.get === 'function') {
        const v = headers.get('retry-after');
        if (v !== undefined && v !== null) return v;
    }
    return headers['retry-after'];
}

/** @param {object} err @returns {boolean} */
function isTooManyRequests(err) {
    return !!(err && err.response && err.response.status === 429);
}

module.exports = { retryAfterMs, retryAfterHeader, isTooManyRequests, DEFAULT_WAIT_MS, MIN_WAIT_MS, MAX_WAIT_MS };
