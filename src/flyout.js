/**
 * The tray flyout window (Batch DT3): a small frameless window next to the
 * tray icon, like OneDrive's. Windows draws the native tray menu itself, so
 * it cannot show colour, buttons or progress; this window can. The
 * right-click menu stays as the plain fallback (src/tray-state.js).
 *
 * Made once and hidden rather than closed, so it opens at once. It hides
 * when it loses focus, on Esc, and after any action.
 *
 * Electron is injected (BrowserWindow, screen) so the show/hide rules can be
 * tested without a display.
 */
const { flyoutBounds } = require('./flyout-position');

const WIDTH = 392;            // 360 px panel + 16 px transparent margin each side for the shadow
const MIN_HEIGHT = 160;
const DEFAULT_HEIGHT = 520;
// Clicking the tray icon while the flyout is open first blurs (hides) it,
// then delivers the click. A click this soon after a blur is that same
// click: it must not open the window again.
const REOPEN_GUARD_MS = 300;

/**
 * @param {object} deps
 * @param {Function} deps.BrowserWindow
 * @param {object} deps.screen - Electron's screen
 * @param {() => object|null} deps.getTrayBounds
 * @param {string} deps.preload - absolute path of preload-flyout.js
 * @param {string} deps.html - absolute path of renderer/flyout.html
 * @param {() => number} [deps.now]
 */
function createFlyout({ BrowserWindow, screen, getTrayBounds, preload, html, now = Date.now }) {
    let win = null;
    let height = DEFAULT_HEIGHT;
    let hiddenByBlurAt = -Infinity;

    function ensureWindow() {
        if (win && !win.isDestroyed()) return win;
        win = new BrowserWindow({
            width: WIDTH,
            height,
            show: false,
            frame: false,
            transparent: true,
            backgroundColor: '#00000000',
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            hasShadow: false,
            title: 'Quework Desktop',
            webPreferences: {
                preload,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                spellcheck: false,
            },
        });
        // A page of our own, never anything else: no navigation, no popups.
        win.webContents.on('will-navigate', e => e.preventDefault());
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.on('blur', () => {
            if (win && !win.isDestroyed() && win.isVisible()) {
                win.hide();
                hiddenByBlurAt = now();
            }
        });
        win.on('closed', () => { win = null; });
        win.loadFile(html);
        return win;
    }

    function place() {
        const trayBounds = getTrayBounds();
        const point = trayBounds && (trayBounds.x || trayBounds.y)
            ? { x: trayBounds.x, y: trayBounds.y }
            : screen.getCursorScreenPoint();
        const display = screen.getDisplayNearestPoint(point);
        win.setBounds(flyoutBounds({ trayBounds, display, size: { width: WIDTH, height } }));
    }

    function show() {
        ensureWindow();
        place();
        win.show();
        win.focus();
    }

    function hide() {
        if (win && !win.isDestroyed() && win.isVisible()) win.hide();
    }

    function isVisible() {
        return !!(win && !win.isDestroyed() && win.isVisible());
    }

    /** The tray icon's click: open, or close if open. */
    function toggle() {
        if (isVisible()) {
            hide();
            return 'hidden';
        }
        if (now() - hiddenByBlurAt < REOPEN_GUARD_MS) return 'ignored';
        show();
        return 'shown';
    }

    /** The page's measured height, kept within the screen and re-placed. */
    function setHeight(h) {
        if (typeof h !== 'number' || !Number.isFinite(h)) return;
        height = Math.max(MIN_HEIGHT, Math.min(1000, Math.ceil(h)));
        if (isVisible()) place();
    }

    function send(channel, payload) {
        if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    }

    /** True only for this window's own page: IPC from anything else is refused. */
    function isOwnSender(sender) {
        return !!(win && !win.isDestroyed() && sender === win.webContents);
    }

    return { show, hide, toggle, isVisible, setHeight, send, isOwnSender, REOPEN_GUARD_MS };
}

module.exports = { createFlyout, WIDTH, MIN_HEIGHT, DEFAULT_HEIGHT, REOPEN_GUARD_MS };
