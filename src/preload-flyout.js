/**
 * contextBridge for the tray flyout (Batch DT3): window.quework.
 * Four calls and nothing else. main.js checks every call comes from the
 * flyout's own page and runs only actions from its fixed list.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('quework', {
    getState: () => ipcRenderer.invoke('flyout:get-state'),
    onState: (callback) => {
        ipcRenderer.on('flyout:state', (_event, state) => callback(state));
    },
    action: (name) => ipcRenderer.invoke('flyout:action', name),
    reportHeight: (height) => ipcRenderer.send('flyout:height', height),
});
