const chokidar = require('chokidar');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');

const store = new Store({ name: 'taxone-settings' });

let watcher = null;

// The default for NEW installs only. Existing installs are pinned to the
// legacy folder by migrateLegacyWatchPath() below.
const DEFAULT_WATCH_PATH = path.join(require('os').homedir(), 'QueworkWatch');
const LEGACY_DEFAULT_WATCH_PATH = path.join(require('os').homedir(), 'TaxoneWatch');

// Allowed file extensions (matches Laravel's allowed upload list)
const ALLOWED_EXTENSIONS = new Set([
    '.pdf', '.jpg', '.jpeg', '.png', '.heic', '.tiff', '.gif', '.webp',
    '.xlsx', '.xls', '.csv', '.doc', '.docx', '.txt', '.zip', '.msg', '.eml',
]);

function getWatchPath() {
    return store.get('watchPath', DEFAULT_WATCH_PATH);
}

function setWatchPath(p) {
    store.set('watchPath', p);
}

// getWatchPath() falls back to DEFAULT_WATCH_PATH rather than persisting it,
// and setWatchPath() only ever runs from the Settings window — so an install
// whose owner never opened Settings has no watchPath key at all and is
// watching whatever the default happened to be when it was built. Renaming
// that default from TaxoneWatch to QueworkWatch silently moves those installs
// off the folder they have been dropping files into for months. The userData
// pin does not help here: there is no stored value to preserve.
//
// So persist the legacy default for anyone who is demonstrably using it.
// A fresh install has no ~/TaxoneWatch and gets QueworkWatch as intended.
function migrateLegacyWatchPath() {
    if (store.get('_watchPathMigratedV1')) return false;

    let migrated = false;
    if (!store.get('watchPath') && fs.existsSync(LEGACY_DEFAULT_WATCH_PATH)) {
        store.set('watchPath', LEGACY_DEFAULT_WATCH_PATH);
        migrated = true;
    }

    store.set('_watchPathMigratedV1', true);
    return migrated;
}

function getMoveAfterUpload() {
    return store.get('moveAfterUpload', true);
}

function setMoveAfterUpload(v) {
    store.set('moveAfterUpload', !!v);
}

// ─── Files that landed while the app was closed (Batch DT3) ───────
//
// "Seen" is the last moment this install was watching a folder: written at
// quit and every few minutes while watching (so a crash loses at most that).
// "Left waiting" is the files still waiting to be confirmed at that moment.
// At the next start a file already in the folder is offered only if it is
// one of those, or it arrived after "seen". Not a file someone skipped, not
// a file uploaded while "Move to Uploaded" was off, and nothing at all from
// a folder this install has not watched before.

const LEFT_WAITING_MAX = 500;

function saveWatchSnapshot(waitingPaths, now = Date.now()) {
    store.set('watchSeen', { path: getWatchPath(), at: now });
    const paths = (Array.isArray(waitingPaths) ? waitingPaths : [])
        .filter(p => typeof p === 'string')
        .slice(0, LEFT_WAITING_MAX);
    store.set('leftWaiting', { path: getWatchPath(), files: paths });
}

function loadWatchSnapshot() {
    const watchPath = getWatchPath();
    const seen = store.get('watchSeen');
    const left = store.get('leftWaiting');
    return {
        seenAt: seen && seen.path === watchPath && Number.isFinite(seen.at) ? seen.at : null,
        leftWaiting: left && left.path === watchPath && Array.isArray(left.files) ? left.files : [],
    };
}

/**
 * Should a file found by the first scan be offered?
 * @param {string} filePath
 * @param {{birthtimeMs?: number, mtimeMs?: number}|undefined} stats
 * @param {{seenAt: number|null, leftWaiting: string[]}} snapshot
 */
function arrivedWhileClosed(filePath, stats, { seenAt, leftWaiting }) {
    if (leftWaiting.includes(filePath)) return true;
    if (seenAt === null || !stats) return false;
    // A copy keeps the original's modified time on Windows but gets a new
    // creation time; a move keeps both but changes the change time (ctime).
    // So take the latest of the three. An attribute change also moves ctime
    // and can offer a skipped file again: that re-offers, it never loses one.
    const arrived = Math.max(
        Number(stats.birthtimeMs) || 0,
        Number(stats.mtimeMs) || 0,
        Number(stats.ctimeMs) || 0,
    );
    return arrived > seenAt;
}

/**
 * Check if a file path is inside an "Uploaded" folder at any level.
 * Handles both forward and back slashes (Windows compatibility).
 */
function isInUploadedFolder(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    return /\/Uploaded\//i.test(normalized);
}

function isInCancelledFolder(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    return /\/Cancelled\//i.test(normalized);
}

/**
 * Parse folder structure to extract client hint and folder hint.
 */
function parseFileInfo(filePath) {
    // Skip files in Uploaded/Cancelled folders (Windows backslash-safe)
    if (isInUploadedFolder(filePath) || isInCancelledFolder(filePath)) {
        return null;
    }

    const watchPath = getWatchPath();
    const relative = path.relative(watchPath, filePath);
    const parts = relative.split(path.sep);
    const fileName = parts.pop();

    // Skip hidden/temp files
    if (fileName.startsWith('.') || fileName.startsWith('~')) {
        return null;
    }

    // Check extension
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
        return null;
    }

    let clientHint = null;
    let folderHint = null;

    if (parts.length >= 1) {
        if (parts[0].toLowerCase() === 'uploaded' || parts[0].toLowerCase() === 'cancelled') return null;
        clientHint = parts[0];
    }
    if (parts.length >= 2) {
        folderHint = parts.slice(1).join('/');
    }

    return { filePath, fileName, clientHint, folderHint };
}

/**
 * @param {(info: object, meta: {existing: boolean}) => boolean|void} onFile -
 *   returns false when it did not take the file (already listed)
 * @param {object} [opts]
 * @param {boolean} [opts.includeExisting=false] - also look at files already
 *   in the folder (Batch DT3: files that landed while the app was closed).
 * @param {(filePath: string, stats: object|undefined) => boolean} [opts.offerExisting] -
 *   which of those to report; without it, none
 * @param {(existingCount: number) => void} [opts.onReady] - once the first
 *   scan is done, with how many existing files onFile took
 */
function start(onFile, { includeExisting = false, offerExisting = null, onReady = null } = {}) {
    stop();

    const watchPath = getWatchPath();

    if (!fs.existsSync(watchPath)) {
        try {
            fs.mkdirSync(watchPath, { recursive: true });
        } catch (err) {
            console.error('Failed to create watch folder:', err);
            return;
        }
    }

    watcher = chokidar.watch(watchPath, {
        ignored: [
            /(^|[\/\\])\./,
            '**/*.tmp',
            '**/*.crdownload',
            '**/*~',
        ],
        persistent: true,
        ignoreInitial: !includeExisting,
        // The first scan needs each file's times to tell what arrived while closed.
        alwaysStat: includeExisting,
        awaitWriteFinish: {
            stabilityThreshold: 1500,
            pollInterval: 200,
        },
        depth: 5,
    });

    // chokidar reports the files already there first, then 'ready'.
    let ready = false;
    let existingCount = 0;
    const current = watcher;
    watcher.on('add', (filePath, stats) => {
        const info = parseFileInfo(filePath);
        if (!info) return;
        if (!ready && !(offerExisting && offerExisting(filePath, stats))) return;
        console.log(`[watcher] ${ready ? 'New' : 'Existing'} file: ${info.fileName} (client: ${info.clientHint || 'none'})`);
        const taken = onFile(info, { existing: !ready });
        if (!ready && taken !== false) existingCount++;
    });

    watcher.on('ready', () => {
        ready = true;
        // A stop() or a restart since: that watcher's scan is not news.
        if (onReady && watcher === current) onReady(existingCount);
    });

    watcher.on('error', (err) => {
        console.error('[watcher] Error:', err);
    });

    console.log(`[watcher] Watching: ${watchPath}`);
}

function stop() {
    if (watcher) {
        watcher.close();
        watcher = null;
    }
}

function moveToUploaded(filePath) {
    try {
        const dir = path.dirname(filePath);
        const uploadedDir = path.join(dir, 'Uploaded');

        if (!fs.existsSync(uploadedDir)) {
            fs.mkdirSync(uploadedDir, { recursive: true });
        }

        let finalDest = path.join(uploadedDir, path.basename(filePath));
        let i = 1;
        while (fs.existsSync(finalDest)) {
            const ext = path.extname(filePath);
            const stem = path.basename(filePath, ext);
            finalDest = path.join(uploadedDir, `${stem} (${i})${ext}`);
            i++;
        }

        fs.renameSync(filePath, finalDest);
        console.log(`[watcher] Moved to: ${finalDest}`);
    } catch (err) {
        console.error('[watcher] Failed to move file:', err);
    }
}

function moveToCancelled(filePath) {
    try {
        const dir = path.dirname(filePath);
        const cancelledDir = path.join(dir, 'Cancelled');

        if (!fs.existsSync(cancelledDir)) {
            fs.mkdirSync(cancelledDir, { recursive: true });
        }

        let finalDest = path.join(cancelledDir, path.basename(filePath));
        let i = 1;
        while (fs.existsSync(finalDest)) {
            const ext = path.extname(filePath);
            const stem = path.basename(filePath, ext);
            finalDest = path.join(cancelledDir, `${stem} (${i})${ext}`);
            i++;
        }

        fs.renameSync(filePath, finalDest);
        console.log(`[watcher] Cancelled to: ${finalDest}`);
    } catch (err) {
        console.error('[watcher] Failed to cancel file:', err);
    }
}

module.exports = { start, stop, parseFileInfo, saveWatchSnapshot, loadWatchSnapshot, arrivedWhileClosed, getWatchPath, setWatchPath, migrateLegacyWatchPath, getMoveAfterUpload, setMoveAfterUpload, moveToUploaded, moveToCancelled };
