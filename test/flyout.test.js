/**
 * The tray flyout (Batch DT3): where it opens (src/flyout-position.js) and
 * how it opens and closes (src/flyout.js), on a fake BrowserWindow and
 * screen. Plus static checks on its page and preload: no markup from state,
 * a strict CSP, and a four-call bridge.
 *
 * No test framework — run with `node test/flyout.test.js`.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { flyoutBounds, taskbarEdge } = require('../src/flyout-position');
const { createFlyout, WIDTH, MIN_HEIGHT, REOPEN_GUARD_MS } = require('../src/flyout');

let passed = 0;
function ok(name) { console.log(`  ok  ${name}`); passed++; }

// 1920x1080 display with a 48 px taskbar on each edge in turn.
const B = { x: 0, y: 0, width: 1920, height: 1080 };
const display = (edge, offset = { x: 0, y: 0 }) => {
    const bounds = { ...B, x: offset.x, y: offset.y };
    const wa = { ...bounds };
    if (edge === 'bottom') wa.height -= 48;
    if (edge === 'top') { wa.y += 48; wa.height -= 48; }
    if (edge === 'left') { wa.x += 48; wa.width -= 48; }
    if (edge === 'right') wa.width -= 48;
    return { bounds, workArea: wa };
};
const size = { width: 392, height: 500 };

// ─── Placement ────────────────────────────────────────────────────
{
    for (const edge of ['bottom', 'top', 'left', 'right']) {
        assert.strictEqual(taskbarEdge(display(edge).bounds, display(edge).workArea), edge);
    }
    // Auto-hide taskbar: work area equals the display.
    assert.strictEqual(taskbarEdge(B, B), 'bottom');

    // Bottom taskbar, icon near the right: centred on the icon, flush on the work area's bottom.
    let r = flyoutBounds({ trayBounds: { x: 1700, y: 1040, width: 24, height: 24 }, display: display('bottom'), size });
    assert.deepStrictEqual(r, { x: 1516, y: 532, width: 392, height: 500 });

    // Icon at the far right: clamped inside the work area.
    r = flyoutBounds({ trayBounds: { x: 1900, y: 1040, width: 20, height: 24 }, display: display('bottom'), size });
    assert.strictEqual(r.x + r.width, 1920);

    // Top taskbar: under it.
    r = flyoutBounds({ trayBounds: { x: 1700, y: 12, width: 24, height: 24 }, display: display('top'), size });
    assert.strictEqual(r.y, 48);

    // Left / right taskbar: beside it, centred on the icon's height, clamped.
    r = flyoutBounds({ trayBounds: { x: 12, y: 1000, width: 24, height: 24 }, display: display('left'), size });
    assert.deepStrictEqual([r.x, r.y], [48, 580]);
    r = flyoutBounds({ trayBounds: { x: 1884, y: 300, width: 24, height: 24 }, display: display('right'), size });
    assert.deepStrictEqual([r.x, r.y], [1920 - 48 - 392, 62]);

    // A second monitor to the left (negative coordinates).
    r = flyoutBounds({ trayBounds: { x: -300, y: 1040, width: 24, height: 24 }, display: display('bottom', { x: -1920, y: 0 }), size });
    assert.deepStrictEqual([r.x, r.y], [-300 + 12 - 196, 532]);

    // Unknown tray position (0,0): bottom-right corner of the work area.
    r = flyoutBounds({ trayBounds: { x: 0, y: 0, width: 0, height: 0 }, display: display('bottom'), size });
    assert.deepStrictEqual([r.x, r.y], [1920 - 392, 532]);
    r = flyoutBounds({ trayBounds: null, display: display('bottom'), size });
    assert.deepStrictEqual([r.x, r.y], [1920 - 392, 532]);

    // Taller than the work area: cut to fit (the page scrolls inside).
    r = flyoutBounds({ trayBounds: { x: 1700, y: 1040, width: 24, height: 24 }, display: display('bottom'), size: { width: 392, height: 2000 } });
    assert.deepStrictEqual([r.y, r.height], [0, 1032]);
    ok('placement: taskbar on each edge, clamped, second monitor, unknown icon, too tall');
}

// ─── The window: open, close, the reopen guard, IPC sender ───────
function harness() {
    let clock = 1000;
    const wins = [];
    class FakeWindow extends EventEmitter {
        constructor(opts) {
            super();
            this.opts = opts;
            this.visible = false;
            this.destroyed = false;
            this.bounds = null;
            this.sent = [];
            this.webContents = new EventEmitter();
            this.webContents.send = (ch, p) => this.sent.push([ch, p]);
            this.webContents.setWindowOpenHandler = fn => { this.openHandler = fn; };
            wins.push(this);
        }
        loadFile(f) { this.file = f; }
        setBounds(b) { this.bounds = b; }
        show() { this.visible = true; }
        hide() { this.visible = false; }
        focus() {}
        isVisible() { return this.visible; }
        isDestroyed() { return this.destroyed; }
    }
    const screen = {
        getCursorScreenPoint: () => ({ x: 5, y: 5 }),
        getDisplayNearestPoint: () => display('bottom'),
    };
    const f = createFlyout({
        BrowserWindow: FakeWindow, screen,
        getTrayBounds: () => ({ x: 1700, y: 1040, width: 24, height: 24 }),
        preload: '/p/preload-flyout.js', html: '/p/flyout.html', now: () => clock,
    });
    return { f, wins, advance: ms => { clock += ms; } };
}

{
    const { f, wins, advance } = harness();
    assert.strictEqual(wins.length, 0, 'nothing made until first opened');
    assert.strictEqual(f.toggle(), 'shown');
    const w = wins[0];
    assert.strictEqual(w.opts.webPreferences.contextIsolation, true);
    assert.strictEqual(w.opts.webPreferences.nodeIntegration, false);
    assert.strictEqual(w.opts.webPreferences.sandbox, true);
    assert.strictEqual(w.opts.webPreferences.preload, '/p/preload-flyout.js');
    assert.strictEqual(w.opts.frame, false);
    assert.strictEqual(w.opts.skipTaskbar, true);
    assert.strictEqual(w.file, '/p/flyout.html');
    assert.strictEqual(w.bounds.width, WIDTH);

    // No navigation, no popups.
    let prevented = false;
    w.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } });
    assert.ok(prevented, 'navigation is blocked');
    assert.deepStrictEqual(w.openHandler(), { action: 'deny' });

    // Clicking the icon again closes it.
    assert.strictEqual(f.toggle(), 'hidden');
    assert.strictEqual(w.visible, false);

    // Clicking the icon while open: Windows blurs first, then clicks. That
    // click must not reopen it.
    advance(1000);
    assert.strictEqual(f.toggle(), 'shown');
    w.emit('blur');
    assert.strictEqual(w.visible, false, 'blur hides it');
    advance(REOPEN_GUARD_MS - 50);
    assert.strictEqual(f.toggle(), 'ignored', 'the click that caused the blur does not reopen');
    advance(100);
    assert.strictEqual(f.toggle(), 'shown', 'a later click does');
    assert.strictEqual(wins.length, 1, 'one window, reused');

    // Only its own page counts as the sender.
    assert.strictEqual(f.isOwnSender(w.webContents), true);
    assert.strictEqual(f.isOwnSender({}), false);
    assert.strictEqual(f.isOwnSender(null), false);

    // Height: clamped, re-placed while open.
    f.setHeight(50);
    assert.strictEqual(w.bounds.height, MIN_HEIGHT);
    f.setHeight(600.2);
    assert.strictEqual(w.bounds.height, 601);
    f.setHeight('900');
    f.setHeight(NaN);
    assert.strictEqual(w.bounds.height, 601, 'non-numbers ignored');

    f.send('flyout:state', { a: 1 });
    assert.deepStrictEqual(w.sent.pop(), ['flyout:state', { a: 1 }]);

    // A destroyed window is made again on the next open.
    w.destroyed = true;
    w.emit('closed');
    assert.strictEqual(f.isVisible(), false);
    assert.strictEqual(f.isOwnSender(w.webContents), false);
    advance(1000);
    assert.strictEqual(f.toggle(), 'shown');
    assert.strictEqual(wins.length, 2);
    ok('window: sandboxed page, no navigation, toggles, blur-then-click does not reopen, own sender only, height clamped');
}

// ─── The page and its bridge ──────────────────────────────────────
{
    const renderer = path.join(__dirname, '..', 'src', 'renderer');
    const html = fs.readFileSync(path.join(renderer, 'flyout.html'), 'utf8');
    const view = fs.readFileSync(path.join(renderer, 'flyout-view.js'), 'utf8');
    const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload-flyout.js'), 'utf8');

    const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    assert.ok(csp, 'the page has a CSP');
    assert.match(csp[1], /default-src 'none'/);
    assert.match(csp[1], /script-src 'self'(;|$)/, 'scripts only from the app, none inline');
    assert.doesNotMatch(html, /<script>(?!\s*<\/script>)[\s\S]*?<\/script>/, 'no inline script');
    assert.doesNotMatch(html, /\son[a-z]+="/i, 'no inline event handlers');

    // State (file names, client names, errors) is drawn as text only.
    assert.doesNotMatch(view, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);

    // The bridge: exactly these four calls.
    const keys = [...preload.matchAll(/^\s{4}(\w+):/gm)].map(m => m[1]);
    assert.deepStrictEqual(keys, ['getState', 'onState', 'action', 'reportHeight']);

    // Every data-action in the page is one main.js handles.
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
    const actions = new Set([...html.matchAll(/data-action="([^"]+)"/g)].map(m => m[1]));
    for (const a of ['sign-in', 'review-waiting', 'retry-failed', 'show-failed', 'resume-queue', 'show-queue']) actions.add(a);
    for (const a of actions) assert.ok(main.includes(`'${a}':`), `main.js handles ${a}`);
    ok('page: strict CSP, no inline script, text only; bridge has four calls; every button maps to a handled action');
}

console.log(`\n${passed} passed`);
