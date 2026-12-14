#!/usr/bin/env node
/**
 * Generate the PWA icons.
 *
 *   node scripts/gen-icons.mjs
 *
 * Uses the project's own PNG encoder (`pipeline/stage6-export.js`) rather than
 * shipping a binary design tool: the encoder is already proven by the Stage 6
 * tests, and this keeps the icons reproducible from source.
 *
 * 1-bit greyscale, black on white. iOS wants an opaque square for
 * apple-touch-icon, which is exactly what this produces.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodePng1Bit } from '../pipeline/stage6-export.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'icons');

const SIZES = [
    { name: 'apple-touch-icon.png', size: 180 },
    { name: 'icon-192.png', size: 192 },
    { name: 'icon-512.png', size: 512 },
];

/**
 * A page with a border and three rules: legible at 180 px, still recognisable
 * at 48 px.
 */
function drawIcon(size) {
    const px = new Uint8Array(size * size).fill(255);
    const ink = (x, y) => {
        if (x >= 0 && x < size && y >= 0 && y < size) px[y * size + x] = 0;
    };

    const inset = Math.round(size * 0.1);
    const thickness = Math.max(2, Math.round(size * 0.045));
    const far = size - inset - 1;

    // Frame: grow inward so the stroke is fully inside the canvas.
    for (let d = 0; d < thickness; d++) {
        for (let y = inset + d; y <= far - d; y++) {
            ink(inset + d, y);
            ink(far - d, y);
        }
        for (let x = inset + d; x <= far - d; x++) {
            ink(x, inset + d);
            ink(x, far - d);
        }
    }

    // Three rules across the inner area.
    const left = inset + thickness * 2;
    const right = far - thickness * 2;
    for (const fraction of [0.36, 0.5, 0.64]) {
        const top = Math.round(size * fraction);
        for (let d = 0; d < thickness; d++) {
            for (let x = left; x < right; x++) ink(x, top + d);
        }
    }

    return px;
}

await mkdir(OUT, { recursive: true });

for (const { name, size } of SIZES) {
    const binary = drawIcon(size);
    const png = await encodePng1Bit({ binary, width: size, height: size });
    await writeFile(join(OUT, name), png);
    console.log(`wrote icons/${name} (${size}x${size}, ${png.length} bytes)`);
}
