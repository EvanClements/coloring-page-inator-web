/**
 * The single definition of what gets published, shared by the service-worker
 * generator and the site stager.
 *
 * Runtime assets are derived from the lock files rather than hardcoded, so a
 * model bump cannot silently leave the precache pointing at a file that no
 * longer exists.
 *
 * Deliberately explicit about what is *not* published: `dev.*`, `test/`,
 * `scripts/`, the lock files, and the planning documents. GitHub Pages in its
 * legacy branch mode publishes everything on the branch, which is why deploy
 * moved to Actions (SPEC §9.4).
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Top-level files that make up the app shell. */
const SHELL_TOP = [
    'index.html',
    'app.js',
    'worker.js',
    'manifest.webmanifest',
];

/** Directories scanned for shell assets, so a new pipeline module cannot be forgotten. */
const SHELL_DIRS = ['pipeline', 'icons'];

/** Files published but not precached (the service worker must not cache itself). */
const STAGED_ONLY = ['sw.js'];

/** Never published. Kept here so the stager and any future auditor agree. */
export const EXCLUDED = [
    'dev.html',
    'dev.js',
    'probe.html',
    'test/',
    'scripts/',
    'sw.template.js',
    'models.lock.json',
    'deps.lock.json',
    'SPEC.md',
    'TODO.md',
    'STATUS.md',
    'README.md',
    'package.json',
    'LICENSE',
];

async function exists(path, root) {
    try {
        await stat(join(root, path));
        return true;
    } catch {
        return false;
    }
}

async function scanDir(dir, root) {
    try {
        const entries = await readdir(join(root, dir), { withFileTypes: true });
        return entries
            .filter((e) => e.isFile() && (e.name.endsWith('.js') || e.name.endsWith('.png')))
            .map((e) => `${dir}/${e.name}`)
            .sort();
    } catch {
        return [];
    }
}

/**
 * Everything fetched during service-worker install.
 * @returns {Promise<string[]>} repo-relative paths, './'-prefixed for the SW
 */
export async function shellFiles(root = '.') {
    const files = [];

    for (const path of SHELL_TOP) {
        if (await exists(path, root)) files.push(path);
    }
    for (const dir of SHELL_DIRS) {
        files.push(...(await scanDir(dir, root)));
    }

    // The ORT entry point is small (~0.12 MB) and required to boot, so it is
    // part of the shell. The wasm next to it is not.
    try {
        const lock = JSON.parse(await readFile(join(root, 'deps.lock.json'), 'utf8'));
        for (const f of lock.files ?? []) {
            if (f.dest?.endsWith('.mjs')) {
                const path = `vendor/${f.dest}`;
                if (await exists(path, root)) files.push(path);
                else console.warn(`pwa-assets: ${path} missing (run scripts/vendor-deps.mjs)`);
            }
        }
    } catch {
        // No lock file yet: the ORT entry simply is not precached.
    }

    return files.sort();
}

/**
 * Everything published: the shell, the service worker itself, and the runtime
 * tier if it has been vendored.
 * @returns {Promise<string[]>}
 */
export async function stagedFiles(root = '.') {
    const shell = await shellFiles(root);
    const runtime = await runtimeFiles(root);
    const extra = [];
    for (const path of STAGED_ONLY) {
        if (await exists(path, root)) extra.push(path);
    }
    return [...new Set([...shell, ...extra, ...runtime])].sort();
}

/**
 * Large assets cached on first fetch rather than at install.
 * @returns {Promise<string[]>}
 */
export async function runtimeFiles(root = '.') {
    const files = [];

    try {
        const deps = JSON.parse(await readFile(join(root, 'deps.lock.json'), 'utf8'));
        for (const f of deps.files ?? []) {
            if (f.dest?.endsWith('.wasm')) files.push(`vendor/${f.dest}`);
        }
    } catch {
        /* nothing to add */
    }

    try {
        const models = JSON.parse(await readFile(join(root, 'models.lock.json'), 'utf8'));
        for (const m of Object.values(models.models ?? {})) {
            if (m.dest) files.push(`vendor/${m.dest}`);
        }
        // Committed-in-repo models are served from their own path.
        for (const m of Object.values(models.bundled ?? {})) {
            if (m.path) files.push(m.path);
        }
    } catch {
        /* nothing to add */
    }

    return [...new Set(files)].sort();
}
