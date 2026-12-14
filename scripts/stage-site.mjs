#!/usr/bin/env node
/**
 * Stage the publishable site into a directory (default `_site`).
 *
 *   node scripts/stage-site.mjs [--out _site]
 *
 * Copies exactly the files `scripts/pwa-assets.mjs` declares, so the deployed
 * artifact cannot drift from what the service worker precaches. This exists
 * because GitHub Pages' legacy branch mode publishes *everything* on the branch
 * -- including dev pages, tests and planning documents (SPEC §9.4).
 *
 * Dependency-free.
 */
import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stagedFiles } from './pwa-assets.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const outIndex = process.argv.indexOf('--out');
const OUT = resolve(ROOT, outIndex > -1 ? process.argv[outIndex + 1] : '_site');

async function exists(path) {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

const files = await stagedFiles(ROOT);

const required = files.filter((p) => !p.startsWith('vendor/') && !p.startsWith('icons/'));
const missing = [];
for (const path of required) {
    if (!(await exists(join(ROOT, path)))) missing.push(path);
}
if (missing.length) {
    console.error(`stage-site: missing required shell file(s): ${missing.join(', ')}`);
    process.exit(1);
}

await rm(OUT, { recursive: true, force: true });

let copied = 0;
let skipped = 0;

for (const path of files) {
    const from = join(ROOT, path);
    if (!(await exists(from))) {
        // vendor/ is gitignored: absent until scripts/vendor-deps.mjs has run.
        console.warn(`stage-site: skipping ${path} (missing — run scripts/vendor-deps.mjs)`);
        skipped++;
        continue;
    }
    const to = join(OUT, path);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
    copied++;
}

console.log(`stage-site: ${copied} file(s) -> ${OUT}${skipped ? `, ${skipped} skipped` : ''}`);
