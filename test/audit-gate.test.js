/**
 * The audit gate's decisions, the reason behind its accepted entries, and the
 * Checks workflow that runs it.
 *
 * No test framework — run with `node test/audit-gate.test.js`.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { evaluate, ACCEPTED } = require('../scripts/npm-audit-gate');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
function ok(name) {
    console.log(`  ok  ${name}`);
    passed++;
}

// ─── What fails, what is printed ──────────────────────────────────

const lock = {
    packages: {
        'node_modules/axios': { version: '1.0.0' },
        'node_modules/electron': { version: '1.0.0', dev: true },
        'node_modules/tar': { version: '1.0.0', dev: true },
        'node_modules/nested/node_modules/tar': { version: '1.0.0' },
    },
};
const ID = 'GHSA-aaaa-bbbb-cccc';
const report = (name, severity, nodes = [`node_modules/${name}`]) => ({
    vulnerabilities: {
        [name]: { name, severity, nodes, via: [{ url: `https://github.com/advisories/${ID}`, title: 'T', severity }, 'a-pointer'] },
    },
});
const accepts = name => [{ advisory: ID, package: name, reason: 'R' }];
const passes = (audit, accepted = [], l = lock) => evaluate(audit, l, accepted).ok;

{
    assert.strictEqual(passes({ vulnerabilities: {} }), true);
    assert.strictEqual(passes(report('axios', 'high')), false);
    assert.strictEqual(passes(report('axios', 'critical')), false);
    assert.strictEqual(passes(report('axios', 'moderate')), true);
    ok('a high or critical advisory in a shipped package fails; lower ones are printed');

    assert.strictEqual(passes(report('electron', 'high')), false);
    ok('Electron counts as shipped although it is a devDependency');

    const tool = evaluate(report('tar', 'high'), lock, []);
    assert.strictEqual(tool.ok, true);
    assert.ok(tool.lines.some(l => l.startsWith('build tool:') && l.includes(ID)));
    assert.strictEqual(passes(report('tar', 'high', ['node_modules/tar', 'node_modules/nested/node_modules/tar'])), false);
    assert.strictEqual(passes(report('tar', 'high', ['node_modules/unknown'])), false);
    assert.strictEqual(passes(report('tar', 'high', [])), false);
    ok('a build tool is printed, unless any copy of it ships or can\'t be placed');

    const accepted = evaluate(report('axios', 'high'), lock, accepts('axios'));
    assert.strictEqual(accepted.ok, true);
    assert.ok(accepted.lines.some(l => l.startsWith('ACCEPTED:')));
    assert.strictEqual(passes(report('axios', 'high'), accepts('xlsx')), false);
    assert.strictEqual(passes(report('axios', 'high'), [{ ...accepts('axios')[0], advisory: 'GHSA-xxxx-xxxx-xxxx' }]), false);
    assert.strictEqual(passes({ vulnerabilities: {} }, accepts('axios')), false);
    ok('an accepted entry covers one advisory on one package, and fails once it is no longer reported');

    for (const broken of [null, {}, { error: { code: 'E' } }, { vulnerabilities: null }]) assert.strictEqual(passes(broken), false);
    ok('no report is a failure, never a pass');
}

// ─── Why the xlsx entries are acceptable ──────────────────────────

const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const WRITE_ONLY = ['utils.json_to_sheet', 'utils.book_new', 'utils.book_append_sheet', 'writeFile'];

// Every mention of the package must be the one plain require, and every use
// of it one of the four calls that build and save a file.
function xlsxProblems(files) {
    const problems = [];
    for (const [name, source] of Object.entries(files)) {
        const code = stripComments(source);
        const mentions = (code.match(/(["'`])xlsx(?:\/[^"'`]*)?\1(?!\s*\])/g) || []).length;
        const requires = (code.match(/const XLSX = require\('xlsx'\);/g) || []).length;
        if (mentions !== requires) problems.push(`${name} loads or names xlsx some other way`);
        const rest = code.replace(/const XLSX = require\('xlsx'\);/g, '');
        for (const [use] of rest.matchAll(/\bXLSX\b(?:\.\w+)*/g)) {
            if (!WRITE_ONLY.includes(use.replace(/^XLSX\.?/, ''))) problems.push(`${name} uses ${use}`);
        }
    }
    return problems;
}

{
    const files = {};
    const walk = dir => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach(e => {
        const f = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(f);
        else if (/\.(js|html)$/.test(e.name)) files[f] = read(f);
    });
    walk('src');
    assert.ok(ACCEPTED.every(e => e.package === 'xlsx'), 'a new accepted package needs its own check here');
    assert.ok(Object.values(files).some(s => s.includes("require('xlsx')")), 'xlsx is not used any more: remove it and its entries');
    assert.deepStrictEqual(xlsxProblems(files), []);

    const base = "const XLSX = require('xlsx');\nXLSX.writeFile(wb, p);\n";
    assert.deepStrictEqual(xlsxProblems({ a: base }), []);
    for (const extra of [
        'XLSX.readFile(p);', 'XLSX.read(b);', 'const { read } = XLSX;', "XLSX['read'](b);", 'XLSX.utils.sheet_to_json(s);',
        "const x = require('xlsx');", "const { read } = require('xlsx');", 'import("xlsx");', "require('xlsx/xlsx.mjs');",
    ]) assert.ok(xlsxProblems({ a: base + extra }).length > 0, `not caught: ${extra}`);
    ok('the app only writes spreadsheets, never reads one');
}

// ─── .github/workflows/checks.yml ─────────────────────────────────

function checksProblems(wf) {
    const problems = [];
    const on = Object.keys(wf.on).sort().join(',');
    if (on !== 'pull_request,push,schedule,workflow_dispatch') problems.push(`triggers: ${on}`);
    if (JSON.stringify(wf.permissions) !== '{}') problems.push('top-level permissions are not {}');
    if (!/^\d+ \d+ \* \* \*$/.test(((wf.on.schedule || [])[0] || {}).cron || '')) problems.push('the audit is not daily');
    if (/\bsecrets\b|github\.token|github\[/i.test(JSON.stringify(wf))) problems.push('names a secret or the job token');
    for (const [name, job] of Object.entries(wf.jobs)) {
        if (JSON.stringify(job.permissions) !== '{"contents":"read"}') problems.push(`${name} is not read-only`);
        for (const s of job.steps) {
            if (s['continue-on-error'] || s.if) problems.push(`${name} has a step that can be skipped or ignored`);
            if (s.uses && !/@[0-9a-f]{40}$/.test(s.uses)) problems.push(`${s.uses} is not pinned`);
            if (/checkout/.test(s.uses || '') && !(s.with && s.with['persist-credentials'] === false)) problems.push(`${name} keeps the checkout token`);
        }
    }
    const { tests = {}, audit = {} } = wf.jobs;
    if (!(tests.steps || []).some(s => s.run === 'npm test')) problems.push('no npm test');
    if (!(audit.steps || []).some(s => s.run === 'npm run audit:gate') || audit.if || audit['continue-on-error']) problems.push('the audit gate does not always run');
    return problems;
}

{
    const checks = yaml.load(read('.github/workflows/checks.yml'));
    const release = yaml.load(read('.github/workflows/release.yml'));
    assert.deepStrictEqual(checksProblems(checks), []);
    for (const [why, mutate] of [
        ['pull_request_target', w => { w.on.pull_request_target = {}; }],
        ['weekly', w => { w.on.schedule = [{ cron: '0 6 * * 1' }]; }],
        ['write access', w => { w.jobs.tests.permissions = { contents: 'write' }; }],
        ['a secret', w => { w.jobs.tests.steps[2].env = { T: '${{ secrets.X }}' }; }],
        ['a moving tag', w => { w.jobs.audit.steps[0].uses = 'actions/checkout@v4'; }],
        ['audit skipped', w => { w.jobs.audit.if = 'false'; }],
        ['audit ignored', w => { w.jobs.audit.steps[2]['continue-on-error'] = true; }],
        ['no tests', w => { w.jobs.tests.steps.pop(); }],
    ]) {
        const copy = JSON.parse(JSON.stringify(checks));
        mutate(copy);
        assert.ok(checksProblems(copy).length > 0, `not caught: ${why}`);
    }
    ok('checks.yml: tests and a daily audit, read-only, pinned, no secret');

    // Electron 42+ and electron-builder 26 need Node 22.12 or newer.
    const versions = [checks, release].flatMap(w => Object.values(w.jobs)).flatMap(j => j.steps)
        .filter(s => /setup-node/.test(s.uses || '')).map(s => s.with['node-version']);
    assert.strictEqual(versions.length, 4);
    assert.ok(versions.every(v => v === 22), `node versions: ${versions}`);
    ok('every job runs Node 22');
}

console.log(`\n${passed} passed`);
