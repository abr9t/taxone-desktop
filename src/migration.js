/**
 * migration.js — File Upload queue engine
 *
 * Manages a persistent queue of files for upload to TaxOne.
 * Queue is saved to disk via electron-store and survives restarts.
 *
 * Lifecycle: scan folder → match clients → enqueue → upload (concurrent) → done
 */

const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const { randomUUID } = require('crypto');
const { retryAfterMs, retryAfterHeader, isTooManyRequests } = require('./retry-after');

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB — matches Laravel upload validation

const JUNK_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const JUNK_EXTENSIONS = new Set(['.tmp', '.crdownload', '.partial', '.sync']);

function isJunkFile(name) {
    if (JUNK_NAMES.has(name)) return true;
    if (name.startsWith('~$') || name.startsWith('.')) return true;
    const ext = path.extname(name).toLowerCase();
    if (JUNK_EXTENSIONS.has(ext)) return true;
    return false;
}

// Fuzzy matching — simple Levenshtein-based
function levenshtein(a, b) {
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = a[i - 1] === b[j - 1]
                ? dp[i - 1][j - 1]
                : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
    }
    return dp[m][n];
}

function normalizeForMatch(str) {
    return str.toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}

/**
 * Status flow: pending → uploading → completed | failed
 * Failed items can be retried → back to pending
 */
const FILE_STATUS = {
    PENDING: 'pending',
    UPLOADING: 'uploading',
    COMPLETED: 'completed',
    FAILED: 'failed',
    SKIPPED: 'skipped',
};

const QUEUE_STATUS = {
    IDLE: 'idle',
    RUNNING: 'running',
    PAUSED: 'paused',
};

class MigrationQueue {
    /**
     * @param {object} opts
     * @param {Function} opts.uploadFn - (file) => Promise<{document_id, filename, path}>
     * @param {Function} opts.onProgress - (stats) => void — called on every status change
     * @param {Function} opts.onFileUpdate - (file) => void — called when a single file changes
     * @param {number} [opts.concurrency=3] - max simultaneous uploads
     * @param {number} [opts.maxRetries=3] - max retries per file before giving up
     */
    constructor(opts) {
        this.store = new Store({
            name: 'migration-queue',
            defaults: {
                files: [],        // Array of file entries
                status: QUEUE_STATUS.IDLE,
                history: [],      // Completed upload records (kept separate for perf)
                importRows: [],   // Persistent import tab staging rows
            },
        });

        this.uploadFn = opts.uploadFn;
        this.onProgress = opts.onProgress || (() => {});
        this.onFileUpdate = opts.onFileUpdate || (() => {});
        this.onComplete = opts.onComplete || (() => {});
        this.concurrency = opts.concurrency || 3;
        this.maxRetries = opts.maxRetries || 5;

        this.activeUploads = 0;
        // Set by a 429 (Batch DT3): no upload starts before this time.
        this._resumeAt = null;
        this._resumeTimer = null;
        this._status = this.store.get('status', QUEUE_STATUS.IDLE);
        // A quit or crash mid-run leaves 'running' saved, and start() returns
        // early on it, so autoResume() would upload nothing and pending files
        // would wait for good. Nothing runs before start(): load it as idle.
        // A saved 'paused' is kept here (autoResume() still ignores it;
        // BACKLOG.md).
        if (this._status === QUEUE_STATUS.RUNNING) {
            this._status = QUEUE_STATUS.IDLE;
            this.store.set('status', QUEUE_STATUS.IDLE);
        }

        // Per-batch counters — reset on each start()
        this._batchCompleted = 0;
        this._batchSkipped = 0;
        this._batchFailed = 0;

        // In-memory file and history arrays — avoid reading from store on every access
        this._files = this.store.get('files', []);
        this._history = this.store.get('history', []);
        this._saveTimer = null;
        this._historySaveTimer = null;

        // On construct, reset any files stuck in 'uploading' (from a crash) back to pending
        this._recoverCrashedUploads();
    }

    // ── Getters ──────────────────────────────────────────────────────────

    get files() {
        return this._files;
    }

    get history() {
        return this._history;
    }

    get status() {
        return this._status;
    }

    // ── Debounced Save ──────────────────────────────────────────────────

    _scheduleSave() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.store.set('files', this._files);
        }, 2000);
    }

    _scheduleHistorySave() {
        if (this._historySaveTimer) return;
        this._historySaveTimer = setTimeout(() => {
            this._historySaveTimer = null;
            this.store.set('history', this._history);
        }, 2000);
    }

    flushSave() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        this.store.set('files', this._files);
        if (this._historySaveTimer) {
            clearTimeout(this._historySaveTimer);
            this._historySaveTimer = null;
        }
        this.store.set('history', this._history);
    }

    getStats() {
        const files = this.files;
        const total = files.length;
        const completed = files.filter(f => f.status === FILE_STATUS.COMPLETED).length;
        const failed = files.filter(f => f.status === FILE_STATUS.FAILED).length;
        const pending = files.filter(f => f.status === FILE_STATUS.PENDING).length;
        const uploading = files.filter(f => f.status === FILE_STATUS.UPLOADING).length;
        const skipped = files.filter(f => f.status === FILE_STATUS.SKIPPED).length;

        return {
            total,
            completed,
            failed,
            pending,
            uploading,
            skipped,
            queueStatus: this._status,
            resumeAt: this._resumeAt && this._resumeAt > Date.now() ? this._resumeAt : null,
            percent: total > 0 ? Math.round(((completed + skipped) / total) * 100) : 0,
        };
    }

    // ── Scanning & Enqueueing ────────────────────────────────────────────

    /**
     * Scan a single client folder. The folder's basename = client name.
     * Walk its contents for files.
     *
     * @param {string} clientFolderPath - path to the client folder
     * @returns {{ name: string, path: string, files: Array<{relativePath, absolutePath, size}> }}
     */
    scanClientFolder(clientFolderPath) {
        const name = path.basename(clientFolderPath);
        const files = this._walkDir(clientFolderPath, clientFolderPath);
        for (const file of files) {
            if (file.size > MAX_FILE_SIZE) file.oversized = true;
        }
        return { name, path: clientFolderPath, files };
    }

    /**
     * Recursively walk a directory and return relative file paths.
     */
    _walkDir(dir, baseDir) {
        const results = [];
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return results;
        }

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.')) {
                    results.push(...this._walkDir(fullPath, baseDir));
                }
            } else {
                if (isJunkFile(entry.name)) continue;
                const relativePath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
                let size = 0;
                try { size = fs.statSync(fullPath).size; } catch { /* ignore */ }
                results.push({ relativePath, absolutePath: fullPath, size });
            }
        }

        return results;
    }

    /**
     * Match scanned client folder names against TaxOne clients.
     *
     * @param {Array<{name}>} scannedFolders - from scanFolder result
     * @param {Array<{id, name}>} taxoneClients - from API
     * @returns {Array<{folderName, matchType, client: {id, name}|null, candidates: Array}>}
     */
    matchClients(scannedFolders, taxoneClients) {
        const results = [];

        for (const folder of scannedFolders) {
            const normalizedFolder = normalizeForMatch(folder.name);

            // Exact match (case-insensitive, stripped)
            const exact = taxoneClients.find(c => normalizeForMatch(c.name) === normalizedFolder);
            if (exact) {
                results.push({
                    folderName: folder.name,
                    matchType: 'exact',
                    client: exact,
                    candidates: [],
                });
                continue;
            }

            // Fuzzy match — find top 3 closest
            const scored = taxoneClients.map(c => ({
                ...c,
                distance: levenshtein(normalizedFolder, normalizeForMatch(c.name)),
            }));
            scored.sort((a, b) => a.distance - b.distance);

            // Threshold: distance <= 30% of folder name length = "close enough" to suggest
            const threshold = Math.max(3, Math.ceil(normalizedFolder.length * 0.3));
            const candidates = scored.filter(c => c.distance <= threshold).slice(0, 3);

            if (candidates.length === 1 && candidates[0].distance <= 2) {
                // Very close single match — auto-suggest but still mark fuzzy
                results.push({
                    folderName: folder.name,
                    matchType: 'fuzzy',
                    client: candidates[0],
                    candidates,
                });
            } else {
                results.push({
                    folderName: folder.name,
                    matchType: candidates.length > 0 ? 'fuzzy' : 'unmatched',
                    client: null,
                    candidates,
                });
            }
        }

        return results;
    }

    /**
     * Enqueue files for upload after client matching is confirmed.
     *
     * @param {Array<{clientId, clientName, folderName, files: Array<{relativePath, absolutePath, size}>, overrideFolderPath?: string}>} mappings
     */
    enqueue(mappings) {
        for (const mapping of mappings) {
            for (const file of mapping.files) {
                // Dedupe by absolutePath
                if (this._files.some(e => e.absolutePath === file.absolutePath)) continue;

                const isOversized = file.oversized === true;
                // Use overrideFolderPath if provided (e.g. from folder picker on loose files)
                const folderPath = mapping.overrideFolderPath != null
                    ? mapping.overrideFolderPath
                    : path.dirname(file.relativePath).replace(/\\/g, '/');
                this._files.push({
                    id: randomUUID(),
                    absolutePath: file.absolutePath,
                    relativePath: file.relativePath,
                    size: file.size,
                    clientId: mapping.clientId,
                    clientName: mapping.clientName,
                    folderName: mapping.folderName,
                    folderPath,
                    filename: path.basename(file.relativePath),
                    status: isOversized ? FILE_STATUS.SKIPPED : FILE_STATUS.PENDING,
                    retries: 0,
                    error: isOversized ? 'File exceeds 100MB upload limit' : null,
                    documentId: null,   // set after successful upload
                    uploadedAt: null,
                });
            }
        }

        this.flushSave();
        this.onProgress(this.getStats());
        this.start();
    }

    getImportRows() {
        return this.store.get('importRows', []);
    }

    setImportRows(rows) {
        this.store.set('importRows', rows);
    }

    getLastClient() {
        return this.store.get('lastClient', null);
    }

    setLastClient(client) {
        this.store.set('lastClient', client);
    }

    // ── Queue Control ────────────────────────────────────────────────────

    start() {
        if (this._status === QUEUE_STATUS.RUNNING) return;
        this._batchCompleted = 0;
        this._batchSkipped = 0;
        this._batchFailed = 0;
        this._status = QUEUE_STATUS.RUNNING;
        this.store.set('status', QUEUE_STATUS.RUNNING);
        this._processNext();
    }

    pause() {
        this._status = QUEUE_STATUS.PAUSED;
        this.store.set('status', QUEUE_STATUS.PAUSED);
        this.flushSave();
        this.onProgress(this.getStats());
    }

    /**
     * Auto-resume: call on app start to pick up where we left off.
     */
    autoResume() {
        const stats = this.getStats();
        if (stats.pending > 0 || stats.uploading > 0) {
            this.start();
            return true;
        }
        return false;
    }

    /**
     * Retry a single failed file.
     */
    retryFile(fileId) {
        const file = this._files.find(f => f.id === fileId);
        if (!file || file.status !== FILE_STATUS.FAILED) return;

        file.status = FILE_STATUS.PENDING;
        file.error = null;
        file.retries = 0;
        this._scheduleSave();
        this.onFileUpdate(file);
        this.onProgress(this.getStats());
        this.start();
    }

    /**
     * Retry all failed files.
     */
    retryAllFailed() {
        let changed = false;

        for (const file of this._files) {
            if (file.status === FILE_STATUS.FAILED) {
                file.status = FILE_STATUS.PENDING;
                file.error = null;
                file.retries = 0;
                changed = true;
            }
        }

        if (changed) {
            this._scheduleSave();
            this.onProgress(this.getStats());
            this.start();
        }
    }

    /**
     * Skip a file (won't be uploaded).
     */
    skipFile(fileId) {
        const file = this._files.find(f => f.id === fileId);
        if (!file || file.status === FILE_STATUS.COMPLETED) return;

        file.status = FILE_STATUS.SKIPPED;
        this._scheduleSave();
        this.onFileUpdate(file);
        this.onProgress(this.getStats());
    }

    /**
     * Clear the queue (completed + failed + pending). Keeps history.
     */
    clearQueue() {
        this._status = QUEUE_STATUS.IDLE;
        this.store.set('status', QUEUE_STATUS.IDLE);
        this._files = [];
        this.flushSave();
        this.onProgress(this.getStats());
    }

    /**
     * Clear only files with a specific status.
     */
    clearByStatus(status) {
        this._files = this._files.filter(f => f.status !== status);
        this.flushSave();
        this.onProgress(this.getStats());
    }

    // ── Internal Processing ──────────────────────────────────────────────

    _recoverCrashedUploads() {
        let changed = false;

        for (const file of this._files) {
            if (file.status === FILE_STATUS.UPLOADING) {
                file.status = FILE_STATUS.PENDING;
                changed = true;
            }
        }

        if (changed) {
            this.flushSave();
        }
    }

    _processNext() {
        if (this._status !== QUEUE_STATUS.RUNNING) return;

        // After a 429 the whole queue waits, not just the file that got it:
        // the limit is per firm and user, so the next file would get one too.
        if (this._resumeAt && Date.now() < this._resumeAt) {
            if (!this._resumeTimer) {
                this._resumeTimer = setTimeout(() => {
                    this._resumeTimer = null;
                    this._processNext();
                }, this._resumeAt - Date.now());
            }
            this.onProgress(this.getStats());
            return;
        }
        this._resumeAt = null;

        const pending = this._files.filter(f => f.status === FILE_STATUS.PENDING);

        // Fill up to concurrency limit
        while (this.activeUploads < this.concurrency && pending.length > 0) {
            const file = pending.shift();
            this.activeUploads++;
            this._uploadFile(file);
        }

        // Check if we're done
        if (this.activeUploads === 0 && pending.length === 0) {
            const stats = this.getStats();
            if (stats.pending === 0 && stats.uploading === 0) {
                const wasRunning = this._status === QUEUE_STATUS.RUNNING;
                this._status = QUEUE_STATUS.IDLE;
                this.store.set('status', QUEUE_STATUS.IDLE);
                this.flushSave();
                if (wasRunning) {
                    this.onComplete({
                        completed: this._batchCompleted,
                        skipped: this._batchSkipped,
                        failed: this._batchFailed,
                    });
                }
            }
        }

        this.onProgress(this.getStats());
    }

    /**
     * Uploads one file in a slot _processNext() has already taken
     * (activeUploads++). Every path gives the slot back exactly once: at the
     * end (the finally below), or after the back-off delay for a retry. The
     * finally is what keeps a throwing onFileUpdate/onProgress callback
     * (called by _updateFile) from holding the slot for good, which stalled a
     * concurrency-1 queue and made restartBlockers() refuse every restart.
     */
    async _uploadFile(file) {
        let releasedLater = false;
        try {
            // Throttle: small delay to avoid overwhelming the server
            await new Promise(resolve => setTimeout(resolve, 500));

            // Mark as uploading
            this._updateFile(file.id, { status: FILE_STATUS.UPLOADING, error: null });

            try {
                // Check file still exists on disk
                if (!fs.existsSync(file.absolutePath)) {
                    throw new Error('File no longer exists on disk');
                }

                const result = await this.uploadFn({
                    absolutePath: file.absolutePath,
                    clientId: file.clientId,
                    folderPath: file.folderPath === '.' ? '' : file.folderPath,
                    filename: file.filename,
                });

                // Server says this file already exists — skip it
                if (result.skipped) {
                    this._updateFile(file.id, {
                        status: FILE_STATUS.SKIPPED,
                        error: 'Already exists in Quework',
                        documentId: result.document_id,
                    });
                    this._batchSkipped++;
                    return;
                }

                // Success
                this._updateFile(file.id, {
                    status: FILE_STATUS.COMPLETED,
                    documentId: result.document_id,
                    uploadedAt: new Date().toISOString(),
                });
                this._batchCompleted++;

                // Add to history
                this._history.unshift({
                    id: file.id,
                    filename: file.filename,
                    clientName: file.clientName,
                    clientId: file.clientId,
                    documentId: result.document_id,
                    uploadedAt: new Date().toISOString(),
                });
                // Keep history capped at 5000
                if (this._history.length > 5000) this._history.length = 5000;
                this._scheduleHistorySave();

            } catch (err) {
                console.error('[upload] error details:', err.response?.status, err.response?.data, err.message);

                // 429: the server's rate limit, not a fault in this file. Put
                // it back as it was (no retry used up) and hold the queue for
                // Retry-After. The slot is given back now; _processNext()
                // waits.
                if (isTooManyRequests(err)) {
                    const resumeAt = Date.now() + retryAfterMs(retryAfterHeader(err), Date.now());
                    this._resumeAt = Math.max(this._resumeAt || 0, resumeAt);
                    this._updateFile(file.id, {
                        status: FILE_STATUS.PENDING,
                        error: 'Waiting: Quework asked us to slow down',
                    });
                    return;
                }

                const retries = (file.retries || 0) + 1;
                const isRetryable = this._isRetryableError(err);

                if (isRetryable && retries <= this.maxRetries) {
                    // Exponential backoff: 2s, 4s, 8s
                    const delay = Math.pow(2, retries) * 1000;
                    this._updateFile(file.id, {
                        status: FILE_STATUS.PENDING,
                        retries,
                        error: `Retry ${retries}/${this.maxRetries}: ${err.message}`,
                    });

                    // The slot stays held through the back-off (restartBlockers
                    // reads it as "about to retry") and is given back here.
                    setTimeout(() => this._releaseSlot(), delay);
                    releasedLater = true;
                    return;
                }

                // Permanent failure
                this._updateFile(file.id, {
                    status: FILE_STATUS.FAILED,
                    retries,
                    error: err.message || 'Upload failed',
                });
                this._batchFailed++;
            }
        } catch (err) {
            // Only bookkeeping gets here (a callback threw inside
            // _updateFile outside the upload's own try: marking the file
            // uploading, or the retry/failure update). A throw while
            // recording a skip or a success still lands in the catch above
            // and is treated as an upload error (pre-existing; BACKLOG.md). A file left
            // marked uploading would never be picked up again and would count
            // as "uploading" for good, so it fails instead: Retry and the
            // reconnect loop can bring it back.
            console.error('[upload] could not record a file update:', err && err.message);
            const entry = this._files.find(f => f.id === file.id);
            if (entry && entry.status === FILE_STATUS.UPLOADING) {
                entry.status = FILE_STATUS.FAILED;
                entry.error = `Upload interrupted: ${(err && err.message) || err}`;
                this._batchFailed++;
                this._scheduleSave();
            }
        } finally {
            if (!releasedLater) this._releaseSlot();
        }
    }

    /** Gives an upload slot back and moves the queue on. Never throws. */
    _releaseSlot() {
        this.activeUploads--;
        try {
            this._processNext();
        } catch (err) {
            console.error('[upload] could not move the queue on:', err && err.message);
        }
    }

    _isRetryableError(err) {
        if (!err) return false;
        if (isTooManyRequests(err)) return true;
        // Network errors, timeouts, 5xx
        if (err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT') return true;
        if (err.code === 'ENOTFOUND') return true;
        if (err.response && err.response.status >= 500) return true;
        if (err.message && (
            err.message.includes('timeout') ||
            err.message.includes('SSL') ||
            err.message.includes('ECONNRESET') ||
            err.message.includes('socket hang up')
        )) return true;
        return false;
    }

    _updateFile(fileId, updates) {
        const idx = this._files.findIndex(f => f.id === fileId);
        if (idx === -1) return;

        Object.assign(this._files[idx], updates);
        this._scheduleSave();
        this.onFileUpdate(this._files[idx]);
        this.onProgress(this.getStats());
    }
}

module.exports = { MigrationQueue, FILE_STATUS, QUEUE_STATUS, MAX_FILE_SIZE };
