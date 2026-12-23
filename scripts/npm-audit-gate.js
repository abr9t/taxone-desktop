#!/usr/bin/env node
/**
 * npm audit gate: the blocking step of .github/workflows/checks.yml.
 *
 *   npm run audit:gate
 *
 * Fails on a high or critical advisory in anything that ships in the
 * installer: every package that is not dev-only, plus Electron itself.
 * Electron is a devDependency, so `npm audit --omit=dev` never reports it,
 * yet it is the largest thing the app ships. Advisories in the build tools
 * and lower severities are printed and do not fail.
 *
 * An ACCEPTED entry covers one advisory on one package, is printed on every
 * run, and fails the gate once npm stops reporting it, so an exception can't
 * outlive its reason. Adding one is Andrzej's decision.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const BLOCKING = ['high', 'critical'];
const SHIPPED_DEV_DEPENDENCIES = ['electron'];

const XLSX_REASON = 'Both xlsx advisories concern reading a spreadsheet; the app only writes one (test/audit-gate.test.js), and npm has no newer version.';
const ACCEPTED = [
    { advisory: 'GHSA-4r6h-8v6p-xvw6', package: 'xlsx', reason: XLSX_REASON },
    { advisory: 'GHSA-5pgg-2g8v-p4x9', package: 'xlsx', reason: XLSX_REASON },
];

function advisoryId(via) {
    const match = /GHSA(?:-[a-z0-9]{4}){3}/i.exec(String(via.url || ''));
    return match ? match[0] : String(via.url || via.source || 'unknown');
}

/**
 * @param {object} audit - `npm audit --json` (auditReportVersion 2)
 * @param {object} lock - the package-lock.json it ran against
 * @returns {{ok: boolean, lines: string[]}}
 */
function evaluate(audit, lock, accepted = ACCEPTED) {
    if (!audit || audit.error || typeof audit.vulnerabilities !== 'object' || audit.vulnerabilities === null) {
        return { ok: false, lines: [`FAIL: npm audit returned no report: ${JSON.stringify((audit && audit.error) || audit)}`] };
    }

    const packages = (lock && lock.packages) || {};
    const lines = [];
    const failures = [];
    const seen = new Set();

    for (const vuln of Object.values(audit.vulnerabilities)) {
        // An unknown node counts as shipped: never wave through what the lock
        // file can't explain.
        const nodes = vuln.nodes || [];
        const shipped = SHIPPED_DEV_DEPENDENCIES.includes(vuln.name)
            || nodes.length === 0
            || nodes.some(node => !packages[node] || packages[node].dev !== true);

        for (const via of vuln.via || []) {
            // A string points at another entry, which carries the advisory.
            if (typeof via !== 'object' || via === null) continue;

            const id = advisoryId(via);
            const severity = String(via.severity || vuln.severity);
            const entry = accepted.find(e => e.advisory === id && e.package === vuln.name);
            const text = `${id} ${severity} on ${vuln.name}: ${via.title || ''}`;
            if (entry) seen.add(entry);

            if (!shipped) lines.push(`build tool: ${text}`);
            else if (!BLOCKING.includes(severity)) lines.push(`below the bar: ${text}`);
            else if (entry) lines.push(`ACCEPTED: ${text}. ${entry.reason}`);
            else failures.push(`FAIL: ${text}`);
        }
    }

    for (const entry of accepted) {
        if (!seen.has(entry)) failures.push(`FAIL: ${entry.advisory} on ${entry.package} is no longer reported; remove it from ACCEPTED.`);
    }

    lines.push(...failures, failures.length === 0 ? 'npm audit gate: PASS' : `npm audit gate: FAIL (${failures.length})`);
    return { ok: failures.length === 0, lines };
}

function main() {
    const root = path.join(__dirname, '..');
    const run = spawnSync('npm', ['audit', '--json'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        shell: process.platform === 'win32',
    });
    let audit;
    try {
        audit = JSON.parse(run.stdout);
    } catch {
        audit = { error: { summary: 'unreadable npm audit output', stderr: run.stderr } };
    }

    const { ok, lines } = evaluate(audit, JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')));
    lines.forEach(line => console.log(line));
    process.exit(ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = { evaluate, ACCEPTED };
