const fs = require('fs');
const path = require('path');
const Store = require('electron-store');

// Where the file and folder pickers open. From Electron 43 on, a dialog given
// no defaultPath opens in Downloads every time instead of the last folder
// used, so the app remembers one folder per picker itself.
const store = new Store({ name: 'taxone-settings' });

const PICKERS = Object.freeze({ upload: 'lastUploadFolder', export: 'lastExportFolder' });

/** The remembered folder, or undefined when there is none or it is gone. */
function lastFolder(picker) {
    const folder = store.get(PICKERS[picker]);
    return typeof folder === 'string' && fs.existsSync(folder) ? folder : undefined;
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
function savePath(picker, fileName) {
    const folder = lastFolder(picker);
    return folder ? path.join(folder, fileName) : fileName;
}

module.exports = { lastFolder, rememberFolder, savePath };
