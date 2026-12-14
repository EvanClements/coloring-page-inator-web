#!/usr/bin/env node
/**
 * Fetch every pinned artifact into `vendor/`, verifying bytes and sha256.
 *
 *   scripts/vendor-deps.mjs              # fetch + verify + write (idempotent)
 *   scripts/vendor-deps.mjs --check      # verify what is on disk, no network
 *   scripts/vendor-deps.mjs --only model # or --only deps
 *   scripts/vendor-deps.mjs --force      # refetch even if already correct
 *
 * `vendor/` is gitignored: the repository stores the *pins*, not the bytes.
 * Deploy runs this script, so the published artifacts are exactly what the
 * lock files describe -- and a pinned revision that no longer resolves, or a
 * hash that drifted, fails the deploy instead of shipping silently.
 *
 * Deliberately dependency-free (Node builtins + global fetch).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'vendor');

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
    console.log(
        [
            'usage: scripts/vendor-deps.mjs [--check] [--force] [--only models|deps]',
            '',
            '  --check   verify vendor/ against the lock files; never touches the network',
            '  --force   refetch even when the existing file already matches',
            '  --only    restrict to one lock file',
        ].join('\n')
    );
    process.exit(0);
}

const CHECK = args.has('--check');
const FORCE = args.has('--force');
const onlyIdx = process.argv.indexOf('--only');
const ONLY = onlyIdx > -1 ? process.argv[onlyIdx + 1] : null;
if (ONLY && ONLY !== 'models' && ONLY !== 'deps') {
    fail(`--only expects 'models' or 'deps', got '${ONLY}'`);
}

function fail(message) {
    console.error(`vendor-deps: ${message}`);
    process.exit(1);
}

function mb(bytes) {
    return `${(bytes / 1e6).toFixed(2)} MB`;
}

async function readJson(name) {
    try {
        return JSON.parse(await readFile(join(ROOT, name), 'utf8'));
    } catch (err) {
        fail(`cannot read ${name}: ${err.message}`);
    }
}

/** Build the uniform list of artifacts both lock files describe. */
async function buildPlan() {
    const plan = [];

    if (!ONLY || ONLY === 'models') {
        const lock = await readJson('models.lock.json');
        for (const [id, m] of Object.entries(lock.models ?? {})) {
            if (!m.repo || !m.revision || !m.file) fail(`model '${id}' is missing repo/revision/file`);
            plan.push({
                kind: 'model',
                id,
                url: `https://huggingface.co/${m.repo}/resolve/${m.revision}/${m.file}`,
                dest: m.dest ?? `models/${id}.onnx`,
                bytes: m.bytes,
                sha256: m.sha256,
            });
        }
    }

    if (!ONLY || ONLY === 'deps') {
        const lock = await readJson('deps.lock.json');
        if (!lock.version || !lock.url_template) fail('deps.lock.json needs version and url_template');
        for (const f of lock.files ?? []) {
            plan.push({
                kind: 'dep',
                id: f.path,
                url: lock.url_template
                    .replace('{version}', lock.version)
                    .replace('{path}', f.path),
                dest: f.dest ?? `ort/${f.path}`,
                bytes: f.bytes,
                sha256: f.sha256,
            });
        }
    }

    if (plan.length === 0) fail('nothing to vendor — both lock files are empty');
    return plan;
}

async function sha256Of(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

async function existing(entry) {
    const path = join(VENDOR, entry.dest);
    try {
        const st = await stat(path);
        if (st.size !== entry.bytes) return null;
        const buf = await readFile(path);
        return (await sha256Of(buf)) === entry.sha256 ? buf : null;
    } catch {
        return null;
    }
}

async function fetchVerified(entry) {
    let res;
    try {
        res = await fetch(entry.url, { redirect: 'follow' });
    } catch (err) {
        fail(`${entry.kind} '${entry.id}': network error: ${err.message}\n  url: ${entry.url}`);
    }
    if (!res.ok) {
        fail(
            `${entry.kind} '${entry.id}': HTTP ${res.status} ${res.statusText}\n` +
                `  url: ${entry.url}\n` +
                `  A pinned revision that no longer resolves usually means the upstream was\n` +
                `  deleted or rewritten. Do not "fix" this by switching to a branch.`
        );
    }

    const buf = Buffer.from(await res.arrayBuffer());

    if (buf.length !== entry.bytes) {
        fail(
            `${entry.kind} '${entry.id}': size mismatch\n` +
                `  expected ${entry.bytes} bytes (${mb(entry.bytes)})\n` +
                `  got      ${buf.length} bytes (${mb(buf.length)})`
        );
    }

    const got = await sha256Of(buf);
    if (got !== entry.sha256) {
        fail(
            `${entry.kind} '${entry.id}': sha256 mismatch\n` +
                `  expected ${entry.sha256}\n` +
                `  got      ${got}\n` +
                `  The artifact changed under a pinned revision, or the lock file is wrong.`
        );
    }

    return buf;
}

async function writeAtomic(destRel, buf) {
    const path = join(VENDOR, destRel);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp.${process.pid}`;
    await writeFile(tmp, buf);
    await rename(tmp, path);
}

async function verifyOnly(plan) {
    const bad = [];
    for (const entry of plan) {
        const buf = await existing(entry);
        const present = buf !== null;
        report(present ? 'ok  ' : 'MISS', entry, present ? 'matches lock' : 'missing or mismatched');
        if (!present) bad.push(entry);
    }
    if (bad.length) {
        fail(
            `${bad.length} artifact(s) missing or not matching the lock.\n` +
                `  Run scripts/vendor-deps.mjs to fetch them.`
        );
    }
    console.log(`vendor-deps: ${plan.length} artifact(s) verified against the lock files.`);
}

function report(tag, entry, detail) {
    const label = `${entry.kind}:${entry.id}`;
    console.log(`  ${tag} ${label.padEnd(46)} ${mb(entry.bytes).padStart(9)}  ${detail}`);
}

async function main() {
    const plan = await buildPlan();

    if (CHECK) {
        await verifyOnly(plan);
        return;
    }

    console.log(`vendor-deps: ${plan.length} artifact(s) -> ${VENDOR}`);

    let fetched = 0;
    let cached = 0;

    for (const entry of plan) {
        if (!FORCE && (await existing(entry))) {
            report('cached', entry, 'already correct');
            cached++;
            continue;
        }
        report('fetch', entry, entry.url);
        const buf = await fetchVerified(entry);
        await writeAtomic(entry.dest, buf);
        report('ok   ', entry, 'verified + written');
        fetched++;
    }

    console.log(`vendor-deps: done — ${fetched} fetched, ${cached} already correct.`);
}

await main().catch((err) => {
    if (err?.message) fail(err.message);
    throw err;
});
