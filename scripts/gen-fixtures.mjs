#!/usr/bin/env node
/**
 * Generate the synthetic test fixtures described in SPEC §10.2.
 *
 *   node scripts/gen-fixtures.mjs
 *
 * Everything is drawn procedurally — no scraped images — so licences stay
 * clean. Outputs go to test/fixtures/ and are committed (small PNG/JPEG).
 * Re-running must be byte-stable in content (sharp PNG encoders are stable on
 * one machine, but the fixtures are committed rather than regenerated in CI,
 * for the same reason the icons are).
 */
import sharp from 'sharp';
import { encodePng1Bit } from '../pipeline/stage6-export.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test', 'fixtures');

function canvas(w, h, fill = [255, 255, 255, 255]) {
    const data = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
        data[i * 4] = fill[0];
        data[i * 4 + 1] = fill[1];
        data[i * 4 + 2] = fill[2];
        data[i * 4 + 3] = fill[3];
    }
    return {
        w,
        h,
        data,
        set(x, y, [r, g, b, a = 255]) {
            if (x < 0 || y < 0 || x >= w || y >= h) return;
            const i = (y * w + x) * 4;
            data[i] = r;
            data[i + 1] = g;
            data[i + 2] = b;
            data[i + 3] = a;
        },
        rect(x0, y0, rw, rh, color) {
            for (let y = y0; y < y0 + rh; y++) for (let x = x0; x < x0 + rw; x++) this.set(x, y, color);
        },
        ellipse(cx, cy, rx, ry, color) {
            for (let y = cy - ry; y <= cy + ry; y++) {
                for (let x = cx - rx; x <= cx + rx; x++) {
                    const dx = (x - cx) / rx;
                    const dy = (y - cy) / ry;
                    if (dx * dx + dy * dy <= 1) this.set(x, y, color);
                }
            }
        },
    };
}

async function savePng(name, c) {
    const buf = await sharp(c.data, { raw: { width: c.w, height: c.h, channels: 4 } }).png().toBuffer();
    await writeFile(join(OUT, name), buf);
    console.log(`wrote ${name} (${c.w}x${c.h}, ${buf.length} bytes)`);
}

await mkdir(OUT, { recursive: true });

// 1. transparent PNG — alpha flattening
{
    const c = canvas(200, 200, [0, 0, 0, 0]);
    c.ellipse(100, 100, 70, 70, [30, 30, 30, 255]);
    c.ellipse(100, 100, 40, 40, [250, 250, 250, 255]);
    await savePng('transparent.png', c);
}

// 2. EXIF-rotated JPEG — orientation must be applied unconditionally
{
    const c = canvas(240, 120, [255, 255, 255, 255]);
    c.rect(0, 0, 120, 120, [200, 40, 40, 255]);
    c.rect(120, 0, 120, 120, [40, 60, 200, 255]);
    // Stored landscape with orientation 6 (rotate 90 CW): displays 120x240.
    const buf = await sharp(c.data, { raw: { width: c.w, height: c.h, channels: 4 } })
        .jpeg({ quality: 92 })
        .withMetadata({ orientation: 6 })
        .toBuffer();
    await writeFile(join(OUT, 'exif-rotated.jpg'), buf);
    console.log(`wrote exif-rotated.jpg (240x120 stored, orientation 6, ${buf.length} bytes)`);
}

// 3. 4:3 landscape photo — landscape page orientation
{
    const c = canvas(400, 300, [235, 240, 245, 255]);
    c.rect(0, 220, 400, 80, [150, 180, 210, 255]);
    c.ellipse(200, 130, 60, 60, [220, 120, 40, 255]);
    c.rect(150, 170, 100, 60, [180, 90, 30, 255]);
    await savePng('landscape-4-3.png', c);
}

// 4. portrait subject — portrait page orientation
{
    const c = canvas(300, 400, [245, 245, 240, 255]);
    c.ellipse(150, 140, 60, 70, [90, 70, 60, 255]);
    c.ellipse(150, 320, 90, 120, [50, 90, 140, 255]);
    await savePng('portrait-subject.png', c);
}

// 5. flat logo with wordmark — flat-route resolution / text survival
{
    const c = canvas(400, 200, [255, 255, 255, 255]);
    c.rect(20, 20, 360, 160, [20, 40, 120, 255]);
    c.rect(28, 28, 344, 144, [255, 255, 255, 255]);
    // block "LOGO": 4 letters drawn as rectangles with a hole in the O's
    const letters = [
        [40, 70],
        [120, 70],
        [200, 70],
        [280, 70],
    ];
    for (const [lx, ly] of letters) {
        c.rect(lx, ly, 50, 10, [20, 40, 120, 255]);
        c.rect(lx, ly + 70, 50, 10, [20, 40, 120, 255]);
        c.rect(lx, ly, 10, 80, [20, 40, 120, 255]);
        c.rect(lx + 40, ly, 10, 80, [20, 40, 120, 255]);
    }
    // make the second letter an O (close the middle)
    c.rect(120, 70, 50, 80, [20, 40, 120, 255]);
    c.rect(130, 80, 30, 60, [255, 255, 255, 255]);
    await savePng('logo-wordmark.png', c);
}

// 6. logo with gradient — fringe / double-line handling
{
    const c = canvas(320, 240, [255, 255, 255, 255]);
    for (let y = 0; y < 240; y++) {
        for (let x = 0; x < 320; x++) {
            const t = x / 319;
            c.set(x, y, [Math.round(240 - 160 * t), Math.round(60 + 120 * t), 200, 255]);
        }
    }
    c.ellipse(160, 120, 70, 70, [255, 255, 255, 255]);
    c.ellipse(160, 120, 40, 40, [20, 100, 180, 255]);
    await savePng('logo-gradient.png', c);
}

// 7. cat-like texture — matte bilateral
{
    const c = canvas(320, 320, [90, 80, 75, 255]);
    // deterministic fur-like noise strips
    let s = 123456789;
    const rnd = () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
    for (let y = 0; y < 320; y++) {
        for (let x = 0; x < 320; x++) {
            const v = rnd() < 0.3 ? 140 + Math.round(rnd() * 60) : 70 + Math.round(rnd() * 30);
            c.set(x, y, [v, v - 10, v - 15, 255]);
        }
    }
    c.ellipse(160, 150, 80, 90, [40, 35, 30, 255]);
    c.ellipse(130, 120, 10, 10, [250, 230, 40, 255]);
    c.ellipse(190, 120, 10, 10, [250, 230, 40, 255]);
    await savePng('cat-texture.png', c);
}

// 8. low-contrast car — sparse-line case, density floor
{
    const c = canvas(400, 250, [232, 232, 230, 255]);
    c.rect(60, 120, 280, 70, [214, 214, 212, 255]);
    c.rect(110, 80, 170, 50, [210, 210, 208, 255]);
    c.ellipse(130, 190, 28, 28, [200, 200, 198, 255]);
    c.ellipse(290, 190, 28, 28, [200, 200, 198, 255]);
    await savePng('low-contrast-car.png', c);
}

// 9. 1-px line grid — reweight accuracy
{
    const c = canvas(64, 64, [255, 255, 255, 255]);
    for (let i = 8; i < 64; i += 8) {
        for (let x = 0; x < 64; x++) c.set(x, i, [0, 0, 0, 255]);
        for (let y = 0; y < 64; y++) c.set(i, y, [0, 0, 0, 255]);
    }
    await savePng('line-grid-1px.png', c);
}

// 10. solid black block — HOLLOW_THICK behaviour
{
    const c = canvas(128, 128, [255, 255, 255, 255]);
    c.rect(34, 34, 60, 60, [0, 0, 0, 255]);
    await savePng('solid-block.png', c);
}

// 11. 64x64 minimum — rejection boundary
{
    const c = canvas(64, 64, [255, 255, 255, 255]);
    c.ellipse(32, 32, 20, 20, [30, 120, 60, 255]);
    await savePng('min-64.png', c);
}

// 12. >12 MP — the MAX_INPUT_PIXELS warning threshold (4032x3024 is 12.19 MP).
// Written with our own 1-bit PNG encoder so the committed file stays tiny.
{
    const w = 4000;
    const h = 3200; // 12.8 MP
    const binary = new Uint8Array(w * h).fill(255);
    for (let y = 1600; y < 1640; y++) {
        for (let x = 500; x < 3500; x++) binary[y * w + x] = 0;
    }
    const png = await encodePng1Bit({ binary, width: w, height: h });
    await writeFile(join(OUT, 'large-13mp.png'), png);
    console.log(`wrote large-13mp.png (${w}x${h}, ${(w * h / 1e6).toFixed(1)} MP, ${png.length} bytes)`);
}
