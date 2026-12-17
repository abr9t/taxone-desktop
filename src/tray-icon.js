/**
 * Which tray icon to show: the Quework mark with a dark ring on a light
 * taskbar, a white ring on a dark one (Batch LOGO2).
 *
 * On Windows the taskbar follows "Choose your default Windows mode"
 * (SystemUsesLightTheme), which can differ from the app mode that
 * nativeTheme.shouldUseDarkColors reports: Windows 11's default is a dark
 * taskbar with light apps. Electron 33 has no API for the taskbar's mode,
 * so it is read from the registry with reg.exe. When it cannot be read,
 * the taskbar is taken to be dark (the default on Windows 10 and 11).
 *
 * The icons are made by scripts/generate-icons.mjs; nativeImage picks the
 * @1.25x / @1.5x / @2x file beside each one for the display's scaling.
 */
const path = require('path');

const PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

const TRAY_ICON_FOR_LIGHT_TASKBAR = 'tray-icon.png';
const TRAY_ICON_FOR_DARK_TASKBAR = 'tray-icon-white.png';

/**
 * reg.exe by absolute path: a bare 'reg' would be looked up in the current
 * directory before PATH, so a planted reg.exe there would run instead.
 *
 * @param {object} env - process.env
 * @returns {string}
 */
function regExePath(env) {
    return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'reg.exe');
}

/**
 * Reads SystemUsesLightTheme out of `reg query` output.
 *
 * @param {string} output
 * @returns {boolean|null} true = light taskbar, false = dark, null = not found
 */
function parseSystemUsesLightTheme(output) {
    if (typeof output !== 'string') return null;
    const match = output.match(/^\s*SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)\s*$/im);
    if (!match) return null;
    return parseInt(match[1], 16) !== 0;
}

/**
 * @param {boolean} lightTaskbar
 * @param {boolean} [alert=false] - the twin with the amber attention dot
 *   (Batch DT3), shown while the tray flyout has something that needs the
 *   person (src/tray-state.js, state.attention)
 * @returns {string} the file name in assets/
 */
function trayIconFile(lightTaskbar, alert = false) {
    const file = lightTaskbar ? TRAY_ICON_FOR_LIGHT_TASKBAR : TRAY_ICON_FOR_DARK_TASKBAR;
    return alert ? file.replace(/\.png$/, '-alert.png') : file;
}

/**
 * Whether the taskbar (or menu bar) is light. Never rejects.
 *
 * @param {object} deps
 * @param {string} deps.platform - process.platform
 * @param {Function} deps.execFile - child_process.execFile
 * @param {{shouldUseDarkColors: boolean}} deps.nativeTheme
 * @param {object} [deps.env] - process.env
 * @returns {Promise<boolean>}
 */
function isTaskbarLight({ platform, execFile, nativeTheme, env = process.env }) {
    if (platform !== 'win32') {
        return Promise.resolve(!nativeTheme.shouldUseDarkColors);
    }

    return new Promise((resolve) => {
        try {
            execFile(regExePath(env), ['query', PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'],
                { windowsHide: true, timeout: 5000 },
                (err, stdout) => {
                    resolve(err ? false : parseSystemUsesLightTheme(String(stdout)) === true);
                });
        } catch {
            resolve(false);
        }
    });
}

module.exports = {
    PERSONALIZE_KEY,
    TRAY_ICON_FOR_LIGHT_TASKBAR,
    TRAY_ICON_FOR_DARK_TASKBAR,
    parseSystemUsesLightTheme,
    regExePath,
    trayIconFile,
    isTaskbarLight,
};
