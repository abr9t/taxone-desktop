/**
 * What the tray shows (Batch DT3), built once and rendered three ways: the
 * flyout (renderer/flyout.html), the right-click menu and the tooltip. Pure:
 * main.js gathers the inputs, so every state can be tested without Electron.
 *
 * The flyout gets only what it draws: counts, file and client names of
 * recent uploads, the watch folder, the host name. Never a token, never a
 * full server URL with a path.
 */

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Short, for a status line: never more than about a sentence. */
function shorten(text, max = 120) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The folder's last segment, for display (Windows or POSIX separators). */
function folderName(p) {
    const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : String(p || '');
}

/**
 * "just now", "5 min ago", "2 h ago", "Yesterday", or the date.
 *
 * @param {string|number} when - ISO string or epoch ms
 * @param {number} now - epoch ms
 */
function relativeTime(when, now) {
    const at = typeof when === 'number' ? when : Date.parse(when);
    if (Number.isNaN(at)) return '';
    const mins = Math.floor((now - at) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} h ago`;
    if (hours < 48) return 'Yesterday';
    const d = new Date(at);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** "Resuming in 40 s" / "Resuming in 2 min" / "Resuming now". */
function resumeText(resumeAt, now) {
    const secs = Math.ceil((resumeAt - now) / 1000);
    if (secs <= 0) return 'Resuming now';
    if (secs < 90) return `Resuming in ${secs} s`;
    return `Resuming in ${Math.ceil(secs / 60)} min`;
}

/**
 * @param {object} input
 * @param {string} input.version
 * @param {string|null} input.serverHost - e.g. "caputa.quework.app"
 * @param {'disconnected'|'watching'|'uploading'|'error'} input.connection
 * @param {string|null} input.watchPath
 * @param {number} input.waitingConfirm - watched files waiting in the confirm window
 * @param {number} [input.directUploads] - confirm-window uploads in flight
 * @param {object|null} input.queue - MigrationQueue.getStats() plus {lastError}
 * @param {{downloadedVersion:string|null, checking:boolean}|null} input.update
 * @param {Array<{filename:string, clientName?:string, uploadedAt:string|number}>} input.recent
 * @param {{on:boolean, disabledElsewhere:boolean}|null} input.autoLaunch
 * @param {number} input.now
 */
function buildTrayState(input) {
    const now = input.now;
    const signedIn = input.connection !== 'disconnected';
    const q = input.queue || null;
    const rows = [];

    if (signedIn && input.waitingConfirm > 0) {
        rows.push({
            id: 'waiting',
            text: `${plural(input.waitingConfirm, 'file', 'files')} waiting to be filed`,
            actions: [{ action: 'review-waiting', label: 'Review', primary: true }],
            attention: true,
        });
    }

    // Signed out, the queue can do nothing but fail again: the status says
    // "Sign in" and its rows wait until then.
    if (signedIn && q && q.failed > 0) {
        rows.push({
            id: 'failed',
            text: `${plural(q.failed, 'upload', 'uploads')} failed`,
            detail: q.lastError ? `Last error: ${shorten(q.lastError, 80)}` : null,
            actions: [
                { action: 'retry-failed', label: 'Retry' },
                { action: 'show-failed', label: 'Show' },
            ],
            attention: true,
        });
    }

    const waitingInQueue = q ? q.pending + q.uploading : 0;
    if (signedIn && q && waitingInQueue > 0) {
        const done = q.completed + q.skipped;
        const throttled = q.resumeAt && q.resumeAt > now;
        if (q.queueStatus === 'paused') {
            rows.push({
                id: 'paused',
                text: `Upload queue paused: ${plural(waitingInQueue, 'file', 'files')} left`,
                actions: [{ action: 'resume-queue', label: 'Resume' }],
                attention: true,
            });
        } else if (throttled) {
            rows.push({
                id: 'throttled',
                text: `Uploading ${done} of ${q.total}`,
                detail: `Quework asked us to slow down. ${resumeText(q.resumeAt, now)}.`,
                resumeAt: q.resumeAt,
                actions: [],
            });
        } else if (q.queueStatus === 'running') {
            rows.push({
                id: 'uploading',
                text: `Uploading ${done} of ${q.total}`,
                actions: [{ action: 'show-queue', label: 'Show' }],
            });
        } else {
            // Pending files and an idle queue: nothing will pick them up
            // until someone presses Start (a stuck queue, #b2725).
            rows.push({
                id: 'stalled',
                text: `${plural(waitingInQueue, 'file', 'files')} not uploading`,
                actions: [{ action: 'resume-queue', label: 'Start' }],
                attention: true,
            });
        }
    }

    const attention = rows.some(r => r.attention);
    const busy = (input.directUploads || 0) > 0 || rows.some(r => r.id === 'uploading' || r.id === 'throttled');

    let status;
    if (!signedIn) {
        status = { kind: 'signed-out', title: 'Not signed in', detail: 'Sign in to start uploading' };
    } else if (input.connection === 'error') {
        status = { kind: 'error', title: 'Can\u2019t connect to Quework', detail: 'Check Settings, or sign in again' };
    } else if (attention) {
        status = { kind: 'attention', title: 'Needs your attention', detail: null };
    } else if (busy) {
        status = { kind: 'busy', title: 'Uploading…', detail: null };
    } else {
        status = { kind: 'ok', title: 'Watching for files', detail: 'Everything is uploaded' };
    }

    const recent = (input.recent || [])
        .filter(r => r && r.filename)
        .map(r => ({ ...r, at: typeof r.uploadedAt === 'number' ? r.uploadedAt : Date.parse(r.uploadedAt) }))
        .filter(r => !Number.isNaN(r.at))
        .sort((a, b) => b.at - a.at)
        .slice(0, 5)
        .map(r => ({ file: shorten(r.filename, 80), client: r.clientName ? shorten(r.clientName, 60) : '', when: relativeTime(r.at, now) }));

    const update = input.update || null;

    return {
        version: input.version,
        serverHost: input.serverHost || null,
        signedIn,
        status,
        attention,
        watchFolder: input.watchPath ? { path: input.watchPath, name: folderName(input.watchPath) } : null,
        rows,
        update: update ? { ready: update.downloadedVersion || null, checking: !!update.checking, available: true } : { ready: null, checking: false, available: false },
        recent: signedIn ? recent : [],
        autoLaunch: input.autoLaunch || null,
    };
}

/** One line for the tray tooltip (Windows cuts it at 127 characters). */
function trayTooltip(state) {
    const parts = ['Quework Desktop', state.status.title];
    const first = state.rows[0];
    if (first) parts.push(first.text);
    return shorten(parts.join(' \u2014 '), 127);
}

/**
 * The right-click menu: the plain Windows menu, kept for keyboard and
 * screen-reader users and as the way in if the flyout ever fails. Labels the
 * tests and staff rely on stay as they were ("Version x.y.z",
 * "Check for Updates", "Restart to Update (x.y.z)").
 *
 * @param {object} state - buildTrayState()
 * @param {Record<string, Function>} on - click handlers by action name
 * @returns {Array<object>} a Menu.buildFromTemplate template
 */
function nativeMenuTemplate(state, on) {
    const item = (label, action, extra = {}) => ({ label, click: () => on[action] && on[action](), ...extra });
    const sep = { type: 'separator' };
    const tpl = [
        { label: 'Quework Desktop', enabled: false },
        { label: `Version ${state.version}`, enabled: false },
        sep,
        item('Open Quework Desktop', 'open-flyout'),
        item('Upload files\u2026', 'upload-files'),
    ];
    if (state.watchFolder) tpl.push(item('Open watch folder', 'open-folder'));

    const lines = [];
    for (const row of state.rows) {
        if (row.id === 'waiting') lines.push(item(`${row.text}: Review\u2026`, 'review-waiting'));
        if (row.id === 'failed') lines.push(item(`${row.text}: Show\u2026`, 'show-failed'));
        if (row.id === 'paused' || row.id === 'stalled') lines.push(item(`${row.text}: Resume`, 'resume-queue'));
        if (row.id === 'uploading' || row.id === 'throttled') lines.push({ label: row.text, enabled: false });
    }
    if (lines.length) tpl.push(sep, ...lines);

    tpl.push(sep, item('Settings\u2026', 'settings'));
    if (state.update.available) {
        if (state.update.ready) tpl.push(item(`Restart to Update (${state.update.ready})`, 'restart-update'));
        tpl.push(item(state.update.checking ? 'Checking for Updates...' : 'Check for Updates', 'check-updates', { enabled: !state.update.checking }));
    }
    tpl.push(sep);
    tpl.push(state.signedIn ? item('Sign Out', 'sign-out') : item('Sign In', 'sign-in'));
    tpl.push(item('Quit Quework Desktop', 'quit'));
    return tpl;
}

module.exports = { buildTrayState, nativeMenuTemplate, trayTooltip, relativeTime, resumeText, folderName, shorten };
