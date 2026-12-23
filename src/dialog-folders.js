const fs = require('fs');
const path = require('path');
const Store = require('electron-store');

// Where the file and folder pickers open. From Electron 43 on, a dialog given
// no defaultPath opens in Downloads every time instead of the last folder
// used, so the app remembers one folder per picker itself.
const store = new Store({ name: 'taxone-settings' });

const PICKERS = Object.freeze({ upload: 'lastUploadFolder', export: 'lastExportFolder' });

// A folder on a network drive that is away can take many seconds to answer.
const CHECK_MS = 500;

/**
 * The remembered folder, or undefined when there is none, it is gone, or it
 * does not answer in time. Never blocks the main process.
 */
async function lastFolder(picker, stat = fs.promises.stat) {
    const folder = store.get(PICKERS[picker]);
    if (typeof folder !== 'string') return undefined;
    let timer;
    const tooSlow = new Promise(resolve => { timer = setTimeout(resolve, CHECK_MS, false); });
    const exists = stat(folder).then(stats => stats.isDirectory(), () => false);
    const found = await Promise.race([exists, tooSlow]);
    clearTimeout(timer);
    return found ? folder : undefined;
}

/** A failed write only costs the reminder, never what the person picked. */
function rememberFolder(picker, folder) {
    try {
        store.set(PICKERS[picker], folder);
    } catch (err) {
        console.error('Could not remember the folder:', err.message);
    }
}

/** Where a save dialog starts: the remembered folder plus the file name. */
async function savePath(picker, fileName) {
    const folder = await lastFolder(picker);
    return folder ? path.join(folder, fileName) : fileName;
}

module.exports = { lastFolder, rememberFolder, savePath };
