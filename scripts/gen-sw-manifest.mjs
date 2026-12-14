#!/usr/bin/env node
/**
 * Generate `sw.js` from `sw.template.js`.
 *
 *   node scripts/gen-sw-manifest.mjs          # write sw.js
 *   node scripts/gen-sw-manifest.mjs --check   # exit 1 if sw.js is stale
 *
 * The version is a hash of every precached file's content, so any change to the
 * shell produces a new cache name and the old cache is dropped on activate. A
 * hand-maintained version string is the classic way to serve a zombie app.
 *
 * Dependency-free.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { shellFiles, runtimeFiles } from './pwa-assets.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = join(ROOT, 'sw.template.js');
const OUTPUT = join(ROOT, 'sw.js');

const check = process.argv.includes('--check');

/** `./`-prefixed, because the SW's own URL is the base. */
const asUrl = (path) => `./${path}`;

async function build() {
    const shell = await shellFiles(ROOT);
    const runtime = await runtimeFiles(ROOT);

    const hash = createHash('sha256');
    for (const path of shell) {
        const bytes = await readFile(join(ROOT, path));
        hash.update(path);
        hash.update('\0');
        hash.update(createHash('sha256').update(bytes).digest('hex'));
        hash.update('\n');
    }
    const version = hash.digest('hex').slice(0, 12);

    const template = await readFile(TEMPLATE, 'utf8');
    // Global substitution: a leftover marker on a second line would otherwise
    // ship a literal __VERSION__ into the cache name.
    const fill = (text, marker, value) => text.split(marker).join(value);
    const rendered = fill(
        fill(fill(template, '__VERSION__', version), '__PRECACHE__', JSON.stringify(shell.map(asUrl), null, 4)),
        '__RUNTIME__',
        JSON.stringify(runtime.map(asUrl), null, 4)
    );

    for (const marker of ['__VERSION__', '__PRECACHE__', '__RUNTIME__']) {
        if (rendered.includes(marker)) {
            throw new Error(`template marker ${marker} was not substituted`);
        }
    }

    return { rendered, version, shell, runtime };
}

async function main() {
    const { rendered, version, shell, runtime } = await build();

    if (check) {
        let current = null;
        try {
            current = await readFile(OUTPUT, 'utf8');
        } catch {
            /* missing counts as stale */
        }
        if (current !== rendered) {
            console.error('gen-sw-manifest: sw.js is stale; run node scripts/gen-sw-manifest.mjs');
            process.exit(1);
        }
        console.log(`gen-sw-manifest: sw.js is current (version ${version})`);
        return;
    }

    await writeFile(OUTPUT, rendered);
    console.log(
        `gen-sw-manifest: wrote sw.js — version ${version}, ` +
            `${shell.length} precached, ${runtime.length} runtime`
    );
    for (const path of shell) console.log(`  precache ${path}`);
    for (const path of runtime) console.log(`  runtime  ${path} (cached on first fetch)`);
}

await main().catch((err) => {
    console.error(`gen-sw-manifest: ${err.message}`);
    process.exit(1);
});
