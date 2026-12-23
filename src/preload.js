const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('taxone', {
    // Auth
    login: (data) => ipcRenderer.invoke('auth:login', data),
    signOut: () => ipcRenderer.invoke('auth:sign-out'),
    getSignInUrl: () => ipcRenderer.invoke('auth:get-sign-in-url'),
    getStartupNotice: () => ipcRenderer.invoke('auth:get-startup-notice'),
    openBrowserSignIn: (serverUrl) => ipcRenderer.invoke('auth:open-browser-sign-in', serverUrl),

    // Settings
    getSettings: () => ipcRenderer.invoke('settings:get'),
    saveSettings: (data) => ipcRenderer.invoke('settings:save', data),
    browseFolder: () => ipcRenderer.invoke('settings:browse-folder'),
    getAutoLaunch: () => ipcRenderer.invoke('settings:get-auto-launch'),
    setAutoLaunch: (enabled) => ipcRenderer.invoke('settings:set-auto-launch', enabled),
    showLogin: () => ipcRenderer.invoke('settings:show-login'),

    // Clients
    searchClients: (query) => ipcRenderer.invoke('clients:search', query),

    // Clients
    searchClients: (query) => ipcRenderer.invoke('clients:search', query),
    fetchFolders: (clientId, parentId) => ipcRenderer.invoke('clients:folders', clientId, parentId),

    // Upload
    uploadFile: (data) => ipcRenderer.invoke('upload:file', data),

    // Queue
    cancelFile: (filePath) => ipcRenderer.invoke('upload:cancel', { filePath }),
    queueNext: () => ipcRenderer.invoke('queue:next'),
    getQueueState: () => ipcRenderer.invoke('queue:state'),

    // Events from main process
    onSignInRefresh: (callback) => {
        ipcRenderer.on('sign-in-refresh', () => callback());
    },
    onQueueUpdated: (callback) => {
        ipcRenderer.on('queue-updated', (_, data) => callback(data));
    },
});
