/**
 * The app and tray icons (Batch LOGO2): made from the Quework master mark by
 * scripts/generate-icons.mjs, at the sizes Windows and the tray need, opaque
 * where they should be, with the ring's gap still visible at 32 px, and
 * wired into electron-builder.yml. Also the tray-icon choice (src/tray-icon.js).
 *
 * No test framework — run with `node test/brand-assets.test.js`.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const yaml = require('js-yaml');
const trayIcon = require('../src/tray-icon');

const ROOT = path.join(__dirname, '..');
const asset = (f) => fs.readFileSync(path.join(ROOT, 'assets', f));

let passed = 0;
function ok(name) {
    console.log(`  ok  ${name}`);
    passed++;
}

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG to { width, height, colorType, pixel(x, y) }. */
function decodePng(buf) {
    assert.strictEqual(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'not a PNG');
    let offset = 8;
    let ihdr = null;
    const idat = [];
    while (offset < buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);
        const data = buf.subarray(offset + 8, offset + 8 + len);
        if (type === 'IHDR') {
            ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colorType: data[9], interlace: data[12] };
        } else if (type === 'IDAT') {
            idat.push(data);
        }
        offset += 12 + len;
    }
    assert.ok(ihdr, 'no IHDR');
    assert.strictEqual(ihdr.depth, 8, 'bit depth');
    assert.strictEqual(ihdr.interlace, 0, 'interlaced');
    const channels = { 2: 3, 6: 4 }[ihdr.colorType];
    assert.ok(channels, `colour type ${ihdr.colorType}`);

    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = ihdr.width * channels;
    const out = Buffer.alloc(stride * ihdr.height);
    for (let y = 0; y < ihdr.height; y++) {
        const filter = raw[y * (stride + 1)];
        for (let x = 0; x < stride; x++) {
            const v = raw[y * (stride + 1) + 1 + x];
            const a = x >= channels ? out[y * stride + x - channels] : 0;
            const b = y > 0 ? out[(y - 1) * stride + x] : 0;
            const c = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels] : 0;
            let p;
            if (filter === 0) p = 0;
            else if (filter === 1) p = a;
            else if (filter === 2) p = b;
            else if (filter === 3) p = (a + b) >> 1;
            else {
                const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
                p = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
            }
            out[y * stride + x] = (v + p) & 0xff;
        }
    }
    return {
        ...ihdr,
        pixel(x, y) {
            const i = y * stride + x * channels;
            return { r: out[i], g: out[i + 1], b: out[i + 2], a: channels === 4 ? out[i + 3] : 255 };
        },
    };
}

/** A 32-bit BGRA bitmap entry of a .ico (bottom-up; height counts the AND mask too). */
function decodeDib(buf) {
    const width = buf.readInt32LE(4);
    assert.strictEqual(buf.readUInt16LE(14), 32, 'icon bitmap must be 32-bit');
    const pixels = buf.subarray(buf.readUInt32LE(0));
    return {
        width,
        height: buf.readInt32LE(8) / 2,
        pixel(x, y) {
            const i = ((width - 1 - y) * width + x) * 4;
            return { b: pixels[i], g: pixels[i + 1], r: pixels[i + 2], a: pixels[i + 3] };
        },
    };
}

/** The entries of a .ico (PNG or 32-bit bitmap), by width. */
function icoEntries(buf) {
    assert.strictEqual(buf.readUInt16LE(2), 1, 'not an icon file');
    const entries = new Map();
    for (let i = 0; i < buf.readUInt16LE(4); i++) {
        const dir = 6 + i * 16;
        const size = buf.readUInt32LE(dir + 8);
        const offset = buf.readUInt32LE(dir + 12);
        const data = buf.subarray(offset, offset + size);
        entries.set(buf[dir] || 256, data.readUInt32LE(0) === 40 ? decodeDib(data) : decodePng(data));
    }
    return entries;
}

const isWhite = (p) => p.a === 255 && p.r > 240 && p.g > 240 && p.b > 240;
const isAmber = (p) => p.a > 200 && p.r > 200 && p.g > 120 && p.g < 190 && p.b < 90;

// ─── Masters ──────────────────────────────────────────────────────

// Byte-for-byte copies of abr9t/taxone resources/brand/ at LOGO1 (3ac5984).
// A different hash means the master was edited here; change it in the web
// repo and copy it across instead.
const MASTER_HASHES = {
    'quework-mark.svg': '8b851b194f9358be47cf608cb12d0a6d1cf7cb9ed57d2751f803f22efd14f90d',
    'quework-mark-white.svg': '7de4042aa7d3e6045af7af02802ca549ddc25a4dacae1d6bd8a272a4de902f56',
};
for (const file of Object.keys(MASTER_HASHES)) {
    const svg = asset(path.join('brand', file)).toString('utf8');
    assert.match(svg, /maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"/, `${file}: mask box`);
    assert.match(svg, /<circle cx="48" cy="48" r="30" fill="none" stroke="#(1c1917|ffffff)" stroke-width="13" mask="url\(#qw-gap\)"\/>/, `${file}: ring`);
    assert.match(svg, /<path d="M62 62 L84 84" fill="none" stroke="#e8a020" stroke-width="12" stroke-linecap="round"\/>/, `${file}: amber tail`);
    const hash = crypto.createHash('sha256').update(asset(path.join('brand', file))).digest('hex');
    assert.strictEqual(hash, MASTER_HASHES[file], `${file} changed; copy it from the web repo, never edit it here`);
}
ok('masters: unchanged copies of the web repo\'s marks (sha256 pinned): user-space mask over 0 0 100 100, amber tail');

// ─── App icon ─────────────────────────────────────────────────────

const appPng = decodePng(asset('icon.png'));
assert.strictEqual(appPng.width, 1024);
assert.strictEqual(appPng.height, 1024);
assert.strictEqual(appPng.colorType, 2, 'icon.png must be RGB, no alpha channel');
assert.ok(isWhite(appPng.pixel(0, 0)) && isWhite(appPng.pixel(1023, 1023)), 'white background');
ok('icon.png: 1024 x 1024, opaque RGB on white');

const ico = icoEntries(asset('icon.ico'));
assert.deepStrictEqual([...ico.keys()].sort((a, b) => a - b), [16, 20, 24, 32, 40, 48, 64, 128, 256]);
for (const [size, img] of ico) {
    assert.strictEqual(img.width, size);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            assert.strictEqual(img.pixel(x, y).a, 255, `icon.ico ${size}: transparent pixel at ${x},${y}`);
        }
    }
}
ok('icon.ico: 16 to 256 px, every entry fully opaque');

// The gap at 32 px: where the tail crosses the ring (on the ring's centre
// line, at 45°), walking across the tail, at right angles to it, meets
// amber (the tail), then white (the cut-out gap), then ink (the ring), on
// both sides. Coordinates in mark units, mapped through the 12% padding.
function gapVisible(img, padding) {
    const scale = (img.width * (1 - 2 * padding)) / 78.5;
    const offset = img.width * padding - 11.5 * scale;
    const centre = 48 + 30 / Math.SQRT2;
    return [1, -1].every((side) => {
        const seen = [];
        for (let s = 0; s <= 16; s += 0.25) {
            const d = (side * s) / Math.SQRT2;
            const x = Math.floor(offset + (centre + d) * scale);
            const y = Math.floor(offset + (centre - d) * scale);
            const p = img.pixel(x, y);
            const kind = isAmber(p) ? 'amber' : (isWhite(p) ? 'white' : (p.r < 120 ? 'ink' : 'edge'));
            if (kind !== 'edge' && seen[seen.length - 1] !== kind) seen.push(kind);
        }
        return seen.join(' ').startsWith('amber white ink');
    });
}
assert.ok(gapVisible(ico.get(32), 0.12), 'the gap between tail and ring is not visible at 32 px');
assert.ok(gapVisible(ico.get(256), 0.12));
ok('icon.ico: the gap between tail and ring shows at 32 px');

const icns = asset('icon.icns');
assert.strictEqual(icns.toString('ascii', 0, 4), 'icns');
assert.strictEqual(icns.readUInt32BE(4), icns.length);
const icnsTypes = [];
for (let o = 8; o < icns.length; o += icns.readUInt32BE(o + 4)) icnsTypes.push(icns.toString('ascii', o, o + 4));
assert.ok(icnsTypes.includes('ic10'), `icon.icns has no 1024 px entry (${icnsTypes})`);
ok('icon.icns: a valid icns with the 1024 px entry');

// ─── Tray ─────────────────────────────────────────────────────────

for (const variant of ['tray-icon', 'tray-icon-white']) {
    for (const [suffix, size] of [['', 16], ['@1.25x', 20], ['@1.5x', 24], ['@2x', 32]]) {
        const img = decodePng(asset(`${variant}${suffix}.png`));
        assert.strictEqual(img.width, size, `${variant}${suffix}`);
        assert.strictEqual(img.colorType, 6, `${variant}${suffix} must keep its alpha channel`);
        assert.strictEqual(img.pixel(0, 0).a, 0, `${variant}${suffix}: corner should be transparent`);
    }
}
const ring = (f) => decodePng(asset(f)).pixel(16, 3); // top of the ring, 32 px file
assert.ok(ring('tray-icon@2x.png').r < 60 && ring('tray-icon@2x.png').a > 200, 'tray-icon: dark ring');
assert.ok(ring('tray-icon-white@2x.png').r > 200, 'tray-icon-white: white ring');
ok('tray icons: transparent 16/20/24/32 px, dark ring and white ring variants');

// The -alert twins (Batch DT3): same sizes, same ring, plus an amber dot top
// right that the plain icon does not have there.
for (const variant of ['tray-icon', 'tray-icon-white']) {
    for (const [suffix, size] of [['', 16], ['@1.25x', 20], ['@1.5x', 24], ['@2x', 32]]) {
        const img = decodePng(asset(`${variant}-alert${suffix}.png`));
        assert.strictEqual(img.width, size, `${variant}-alert${suffix}`);
        assert.strictEqual(img.colorType, 6, `${variant}-alert${suffix} must keep its alpha channel`);
        assert.strictEqual(img.pixel(0, 0).a, 0, `${variant}-alert${suffix}: corner should be transparent`);
        const dot = { x: Math.round(size * 0.79), y: Math.round(size * 0.21) };
        assert.ok(isAmber(img.pixel(dot.x, dot.y)), `${variant}-alert${suffix}: amber dot at ${dot.x},${dot.y}`);
        const plain = decodePng(asset(`${variant}${suffix}.png`)).pixel(dot.x, dot.y);
        assert.ok(!isAmber(plain), `${variant}${suffix}: no dot on the plain icon (the check above discriminates)`);
    }
}
assert.ok(ring('tray-icon-alert@2x.png').r < 60, 'tray-icon-alert: still the dark ring');
assert.ok(ring('tray-icon-white-alert@2x.png').r > 200, 'tray-icon-white-alert: still the white ring');
assert.strictEqual(trayIcon.trayIconFile(true, true), 'tray-icon-alert.png');
assert.strictEqual(trayIcon.trayIconFile(false, true), 'tray-icon-white-alert.png');
assert.strictEqual(trayIcon.trayIconFile(false, false), 'tray-icon-white.png');
ok('tray alert icons: amber dot on both variants at every size; trayIconFile picks them');

const sample = (v) => `\r\nHKEY_CURRENT_USER\\${trayIcon.PERSONALIZE_KEY.slice(5)}\r\n    SystemUsesLightTheme    REG_DWORD    ${v}\r\n\r\n`;
assert.strictEqual(trayIcon.parseSystemUsesLightTheme(sample('0x1')), true);
assert.strictEqual(trayIcon.parseSystemUsesLightTheme(sample('0x0')), false);
for (const bad of ['', 'ERROR: The system was unable to find the specified registry key or value.', 'AppsUseLightTheme    REG_DWORD    0x1', null, undefined, 1]) {
    assert.strictEqual(trayIcon.parseSystemUsesLightTheme(bad), null, String(bad));
}
assert.strictEqual(trayIcon.trayIconFile(true), 'tray-icon.png');
assert.strictEqual(trayIcon.trayIconFile(false), 'tray-icon-white.png');
ok('tray-icon: reads SystemUsesLightTheme; light taskbar → dark ring, dark → white ring');

(async () => {
    const reg = (err, stdout) => (cmd, args, opts, cb) => { assert.strictEqual(cmd, 'D:\\Win\\System32\\reg.exe'); assert.ok(opts.windowsHide); cb(err, stdout); };
    const theme = { shouldUseDarkColors: true };
    const env = { SystemRoot: 'D:\\Win' };
    assert.strictEqual(trayIcon.regExePath({ SystemRoot: 'C:\\WINDOWS' }), 'C:\\WINDOWS\\System32\\reg.exe');
    assert.strictEqual(trayIcon.regExePath({}), 'C:\\Windows\\System32\\reg.exe');
    assert.strictEqual(await trayIcon.isTaskbarLight({ platform: 'win32', env, execFile: reg(null, sample('0x1')), nativeTheme: theme }), true);
    assert.strictEqual(await trayIcon.isTaskbarLight({ platform: 'win32', env, execFile: reg(null, sample('0x0')), nativeTheme: theme }), false);
    assert.strictEqual(await trayIcon.isTaskbarLight({ platform: 'win32', env, execFile: reg(new Error('no key'), ''), nativeTheme: { shouldUseDarkColors: false } }), false);
    assert.strictEqual(await trayIcon.isTaskbarLight({ platform: 'win32', env, execFile: () => { throw new Error('ENOENT'); }, nativeTheme: theme }), false);
    assert.strictEqual(await trayIcon.isTaskbarLight({ platform: 'darwin', execFile: () => assert.fail('no reg off Windows'), nativeTheme: { shouldUseDarkColors: false } }), true);
    ok('tray-icon: an unreadable registry means a dark taskbar; off Windows it follows nativeTheme');

    // ─── Wiring ───────────────────────────────────────────────────
    const builder = yaml.load(fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8'));
    for (const icon of [builder.win.icon, builder.nsis.installerIcon, builder.nsis.uninstallerIcon, builder.nsis.installerHeaderIcon]) {
        assert.strictEqual(icon, 'assets/icon.ico');
    }
    assert.strictEqual(builder.mac.icon, 'assets/icon.icns');
    assert.ok(builder.files.includes('assets/**/*'), 'the tray icons ship in assets/');
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
    assert.match(main, /icon: path\.join\(__dirname, '\.\.', 'assets', 'icon\.png'\)/);
    assert.doesNotMatch(main, /'tray-icon\.png'/, 'main.js picks the tray icon through src/tray-icon.js');
    assert.ok(!fs.existsSync(path.join(ROOT, 'assets', 'icon.svg')), 'the old "T" icon source is gone');
    ok('electron-builder.yml and main.js use the generated icons');

    console.log(`\n${passed} passed`);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
