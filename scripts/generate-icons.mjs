#!/usr/bin/env node
/**
 * Regenerates every app and tray icon in assets/ from the Quework master
 * mark (Batch LOGO2). Run from the repository root, after `npm ci`:
 *
 *     node scripts/generate-icons.mjs
 *
 * The masters are assets/brand/quework-mark.svg (dark ring) and
 * quework-mark-white.svg (white ring), copied byte for byte from the web
 * repo (abr9t/taxone resources/brand/, Batch LOGO1). Never edit or redraw
 * them here: change them in the web repo, copy them across, and run this
 * script. Every other image in assets/ is this script's output; edit the
 * script, never an output file. test/brand-assets.test.js checks the
 * outputs (sizes, opaque app icons, the ring's gap at 32 px).
 *
 * Sizing follows the web repo's generate.mjs: app icons are the mark on an
 * opaque white square with 12% padding (Andrzej's default for square app
 * icons, 2026-12-03); tray icons are the mark alone, transparent, cropped
 * close (4% padding) so 16 px stays legible.
 *
 * No new dependency: png2icons (already a devDependency) writes the .icns;
 * resvg (SVG → PNG), png-to-ico and pngjs are installed into a throwaway
 * temp directory on each run and deleted afterwards, so package.json and
 * the lockfile never change. Needs npm with access to the npm registry.
 * Works on Windows too (npm is npm.cmd there and needs a shell).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(ROOT, 'assets');
const BRAND = join(ASSETS, 'brand');

const WHITE = '#ffffff';
const TOOLS = ['@resvg/resvg-js@2.6.2', 'png-to-ico@2.1.8', 'pngjs@7.0.0'];

/* The mark's drawn extent in its 0 0 100 100 box: the ring's outer edge
   (48 ± 36.5) and the tail's round cap (84 + 6). Same numbers as the web
   repo's generate.mjs, so the icons match the web app's. */
const CONTENT = { x: 11.5, w: 78.5 };

/* Windows reads these from the .ico for the exe, shortcuts, taskbar,
   Explorer views and the installer. */
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/* Tray: 16 px at 100% scaling; Electron's nativeImage picks the @Nx file
   that matches the display's scale factor. */
const TRAY_SCALES = [[1, ''], [1.25, '@1.25x'], [1.5, '@1.5x'], [2, '@2x']];
const TRAY_BASE = 16;

/* The attention dot on the -alert tray icons, in the 0 0 100 100 box:
   Quework amber, big enough to read at 16 px (about 6 px across). */
const ALERT_DOT = { cx: 79, cy: 21, r: 19, fill: '#FE9A00' };

/** The drawing inside a master SVG: everything between <svg …> and </svg>. */
function masterBody(file) {
    const svg = readFileSync(join(BRAND, file), 'utf8');
    const match = svg.match(/<svg\b[^>]*viewBox="0 0 100 100"[^>]*>([\s\S]*)<\/svg>/);
    if (!match) {
        throw new Error(`${file} is not a 0 0 100 100 master mark`);
    }

    return match[1];
}

/** The master's content box scaled to fill `1 - 2 * padding`, centred. */
function squareIcon(body, { background = null, padding }) {
    const size = 100;
    const scale = (size * (1 - 2 * padding)) / CONTENT.w;
    const offset = size * padding - CONTENT.x * scale;
    const bg = background ? `<rect width="${size}" height="${size}" fill="${background}"/>` : '';

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">`
        + bg
        + `<g transform="translate(${offset.toFixed(3)} ${offset.toFixed(3)}) scale(${scale.toFixed(5)})">${body}</g>`
        + '</svg>';
}

async function main() {
    const tools = mkdtempSync(join(tmpdir(), 'quework-desktop-icons-'));
    const require = createRequire(import.meta.url);

    try {
        console.log(`Installing ${TOOLS.join(', ')} into ${tools} …`);
        writeFileSync(join(tools, 'package.json'), '{"private":true}');
        const windows = process.platform === 'win32';
        execFileSync(windows ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund', '--silent', ...TOOLS], { cwd: tools, stdio: 'inherit', shell: windows });

        const toolRequire = createRequire(join(tools, 'index.js'));
        const { Resvg } = toolRequire('@resvg/resvg-js');
        const pngToIco = toolRequire('png-to-ico');
        const { PNG } = toolRequire('pngjs');
        const png2icons = require('png2icons');

        const png = (svg, width) => new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng();
        // An opaque icon is saved as RGB with no alpha channel at all, the
        // way the web repo saves its app icons.
        const opaquePng = (svg, width) => PNG.sync.write(PNG.sync.read(png(svg, width)), { colorType: 2 });
        const write = (file, data) => {
            writeFileSync(join(ASSETS, file), data);
            console.log(`  wrote ${relative(ROOT, join(ASSETS, file))}`);
        };

        const dark = masterBody('quework-mark.svg');
        const white = masterBody('quework-mark-white.svg');

        // App icon: window icon (icon.png), Windows exe/installer (icon.ico),
        // macOS (icon.icns; no mac target is built today).
        const app = squareIcon(dark, { background: WHITE, padding: 0.12 });
        const appPng = opaquePng(app, 1024);
        write('icon.png', appPng);
        // RGBA entries for the .ico: Windows renders them reliably, and every
        // pixel is still opaque white or mark.
        write('icon.ico', await pngToIco(ICO_SIZES.map((size) => png(app, size))));
        const icns = png2icons.createICNS(appPng, png2icons.BICUBIC, 0);
        if (!icns) {
            throw new Error('png2icons could not write icon.icns');
        }
        write('icon.icns', icns);

        // Tray: dark ring for a light taskbar, white ring for a dark one
        // (src/tray-icon.js picks). Transparent, cropped close.
        // Each also has an -alert twin with the amber dot (Batch DT3): shown
        // while something needs attention (files waiting, failed uploads, a
        // stalled queue). The dot sits top right, over the ring's gap side.
        for (const [variant, body] of [['tray-icon', dark], ['tray-icon-white', white]]) {
            const tray = squareIcon(body, { padding: 0.04 });
            const alert = tray.replace('</svg>', `<circle cx="${ALERT_DOT.cx}" cy="${ALERT_DOT.cy}" r="${ALERT_DOT.r}" fill="${ALERT_DOT.fill}"/></svg>`);
            for (const [scale, suffix] of TRAY_SCALES) {
                write(`${variant}${suffix}.png`, png(tray, Math.round(TRAY_BASE * scale)));
                write(`${variant}-alert${suffix}.png`, png(alert, Math.round(TRAY_BASE * scale)));
            }
        }
    } finally {
        rmSync(tools, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
