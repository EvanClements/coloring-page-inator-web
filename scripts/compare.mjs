#!/usr/bin/env node
/**
 * Dev-only comparison harness: run the real pipeline over a set of
 * input/expected pairs and report how close the result is.
 *
 *   node scripts/compare.mjs [--out /tmp/compare] [--limit 1000]
 *
 * Not deployed (scripts/ is excluded from the site). Uses dev-only deps:
 * `sharp` for decode/resize and `onnxruntime-node` to run the models on CPU.
 *
 * Normalisation is the important part.
 * - Input is decoded with EXIF orientation applied and downscaled to 2048 long
 *   edge, the same ingest path the browser takes.
 * - The expected image is placed into OUR page geometry (fit-and-centre with
 *   the same 75 px margin), because the question is "if Nano Banana had
 *   produced a Letter page, how close is ours?" — not "do two differently
 *   sized images match pixel-for-pixel".
 * - Both are then area-averaged down to a common working resolution so the
 *   metrics are on the same scale.
 */
import sharp from 'sharp';
import * as ortNode from 'onnxruntime-node';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildFlatLineMap, upscaleRGBA } from '../pipeline/stage4-flat.js';
import { runSegmentation, runLineExtraction } from '../pipeline/stage3-photo.js';
import { rasterizePrint, computeLayout } from '../pipeline/stage5-print.js';
import { edt } from '../pipeline/edt.js';
import { SEGMENTERS, LINE_MODEL } from '../pipeline/segmenters.js';
import { PRINT, FLAT } from '../pipeline/constants.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGES = join(ROOT, 'test-images');
const args = new Set(process.argv.slice(2));
const outIdx = process.argv.indexOf('--out');
const OUT = resolve(outIdx > -1 ? process.argv[outIdx + 1] : '/tmp/compare');
const WORK_LONG = 1000; // common comparison resolution (long edge)
const INK_THRESHOLD = 128;
const TOLERANCE = 4; // px at working resolution for a "hit"

await mkdir(OUT, { recursive: true });

// ----------------------------------------------------------------- decode

/** Decode any image the way the app does: auto-orient, downscale, flatten alpha. */
async function loadInput(path, maxEdge = 2048) {
    const { data, info } = await sharp(path)
        .rotate()
        .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const n = info.width * info.height;
    const rgba = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) {
        const a = data[i * 4 + 3] / 255;
        for (let c = 0; c < 3; c++) {
            rgba[i * 4 + c] = data[i * 4 + c] * a + 255 * (1 - a);
        }
        rgba[i * 4 + 3] = 255;
    }
    return { rgba, w: info.width, h: info.height };
}

async function loadGray(path) {
    const { data, info } = await sharp(path)
        .rotate()
        .flatten({ background: '#ffffff' })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return { gray: data, w: info.width, h: info.height };
}

// ----------------------------------------------------------- normalisation

/** Place a grayscale image into a page of pageW x pageH, fit-and-centred with
 * the same safe margin the app uses. Returns an ink mask (1 = ink). */
function expectedIntoPage({ gray, w: ew, h: eh }, pageW, pageH, margin = PRINT.safeMarginPx) {
    const safeW = pageW - 2 * margin;
    const safeH = pageH - 2 * margin;
    const scale = Math.min(safeW / ew, safeH / eh);
    const dw = Math.max(1, Math.round(ew * scale));
    const dh = Math.max(1, Math.round(eh * scale));
    const ox = Math.round((pageW - dw) / 2);
    const oy = Math.round((pageH - dh) / 2);

    const ink = new Uint8Array(pageW * pageH);
    for (let y = 0; y < dh; y++) {
        let fy = ((y + 0.5) * eh) / dh - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > eh - 1) fy = eh - 1;
        const y0 = Math.floor(fy);
        const y1 = Math.min(y0 + 1, eh - 1);
        const wy = fy - y0;
        for (let x = 0; x < dw; x++) {
            let fx = ((x + 0.5) * ew) / dw - 0.5;
            if (fx < 0) fx = 0;
            else if (fx > ew - 1) fx = ew - 1;
            const x0 = Math.floor(fx);
            const x1 = Math.min(x0 + 1, ew - 1);
            const wx = fx - x0;
            const a = gray[y0 * ew + x0] * (1 - wx) + gray[y0 * ew + x1] * wx;
            const b = gray[y1 * ew + x0] * (1 - wx) + gray[y1 * ew + x1] * wx;
            const v = a * (1 - wy) + b * wy;
            if (v < INK_THRESHOLD) ink[(oy + y) * pageW + ox + x] = 1;
        }
    }
    return { ink, w: pageW, h: pageH };
}

/** Area-average a 0/1 mask down to `targetLong` on its long edge. */
function downscaleMask(mask, w, h, targetLong) {
    const long = Math.max(w, h);
    const scale = Math.min(1, targetLong / long);
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    if (tw === w && th === h) return { mask, w, h };

    const sum = new Float32Array(tw * th);
    const cnt = new Uint32Array(tw * th);
    for (let y = 0; y < h; y++) {
        const ty = Math.min(th - 1, Math.floor((y * th) / h));
        for (let x = 0; x < w; x++) {
            const tx = Math.min(tw - 1, Math.floor((x * tw) / w));
            const i = ty * tw + tx;
            cnt[i]++;
            if (mask[y * w + x]) sum[i]++;
        }
    }
    const out = new Uint8Array(tw * th);
    for (let i = 0; i < out.length; i++) {
        if (cnt[i] && sum[i] / cnt[i] >= 0.5) out[i] = 1;
    }
    return { mask: out, w: tw, h: th };
}

// --------------------------------------------------------------- metrics

function inkFraction(mask) {
    let n = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
    return n / mask.length;
}

/** Distance to nearest paper, for ink pixels: gives an estimate of stroke width.
 *  For a stroke of width W the profile is 1..W/2..1, so 2*p90 ~ W. */
function strokeWidth(mask, w, h) {
    const paper = new Uint8Array(w * h);
    let anyInk = false;
    for (let i = 0; i < mask.length; i++) {
        paper[i] = mask[i] ? 0 : 1;
        if (mask[i]) anyInk = true;
    }
    if (!anyInk) return { p50: 0, p90: 0 };
    const d = edt(paper, w, h);
    const vals = [];
    for (let i = 0; i < mask.length; i++) if (mask[i]) vals.push(d[i]);
    vals.sort((a, b) => a - b);
    const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
    return { p50: 2 * q(0.5), p90: 2 * q(0.9) };
}

/** Chamfer distances between two ink masks of the same dimensions. */
function chamfer(a, b, w, h) {
    const dB = edt(b, w, h); // distance to nearest ink of B, for every pixel
    const dA = edt(a, w, h);
    let sumA = 0;
    let nA = 0;
    let hitA = 0;
    for (let i = 0; i < a.length; i++) {
        if (!a[i]) continue;
        nA++;
        sumA += dB[i];
        if (dB[i] <= TOLERANCE) hitA++;
    }
    let sumB = 0;
    let nB = 0;
    let hitB = 0;
    for (let i = 0; i < b.length; i++) {
        if (!b[i]) continue;
        nB++;
        sumB += dA[i];
        if (dA[i] <= TOLERANCE) hitB++;
    }
    return {
        oursToExpected: nA ? sumA / nA : 0,
        expectedToOurs: nB ? sumB / nB : 0,
        oursWithinTol: nA ? hitA / nA : 0,
        expectedWithinTol: nB ? hitB / nB : 0,
    };
}

// -------------------------------------------------------------- rendering

async function maskToPng(mask, w, h) {
    const buf = Buffer.alloc(w * h * 3);
    for (let i = 0; i < mask.length; i++) {
        const v = mask[i] ? 0 : 255;
        buf[i * 3] = v;
        buf[i * 3 + 1] = v;
        buf[i * 3 + 2] = v;
    }
    return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

/** Side-by-side strip: input | ours | expected, each scaled to a common height. */
async function writeStrip(outPath, panels) {
    const height = 520;
    const resized = [];
    for (const p of panels) {
        const { data, info } = await sharp(p).resize({ height }).toBuffer({ resolveWithObject: true });
        resized.push({ data, info });
    }
    const gap = 12;
    const totalW = resized.reduce((s, r) => s + r.info.width, 0) + gap * (resized.length - 1);
    const canvas = { raw: { width: totalW, height, channels: 3 } };
    let left = 0;
    const composites = resized.map((r) => {
        const c = { input: r.data, left, top: 0 };
        left += r.info.width + gap;
        return c;
    });
    await sharp({ create: { width: totalW, height, channels: 3, background: '#ffffff' } })
        .composite(composites)
        .png()
        .toFile(outPath);
}

async function renderOurs(route, input) {
    const lineBytes = await readFile(join(ROOT, LINE_MODEL.path));

    let lineMap;
    if (route === 'flat') {
        const src = upscaleRGBA(input.rgba, input.w, input.h, FLAT.minLongEdge);
        lineMap = buildFlatLineMap(src.rgba, src.w, src.h, {});
    } else {
        const lineSession = await ortNode.InferenceSession.create(lineBytes);
        const ortLike = { Tensor: ortNode.Tensor };
        let mask = null;
        let maskEdge = 0;
        if (route === 'photo-masked') {
            const segBytes = await readFile(join(ROOT, 'vendor', SEGMENTERS[0].dest));
            const segSession = await ortNode.InferenceSession.create(segBytes);
            const seg = await runSegmentation(
                ortLike,
                segSession,
                input.rgba,
                input.w,
                input.h,
                SEGMENTERS[0]
            );
            mask = seg.mask;
            maskEdge = seg.edge;
        }
        const lines = await runLineExtraction(
            ortLike,
            lineSession,
            input.rgba,
            input.w,
            input.h,
            mask,
            maskEdge
        );
        lineMap = lines;
    }

    const density = route === 'flat' ? PRINT.inkTarget.flat : PRINT.inkTarget.photo;
    const printed = rasterizePrint({
        lineMap: lineMap.data,
        srcW: lineMap.w,
        srcH: lineMap.h,
        paper: 'letter',
        density,
        thickness: route === 'flat' ? PRINT.lineWidthPx : PRINT.photoLineWidthPx,
    });
    return printed;
}

// ------------------------------------------------------------------- main

const dirs = (await readdir(IMAGES, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

const report = [];
const workDims = new Map(); // pageW x pageH -> working dims consistency

for (const name of dirs) {
    const dir = join(IMAGES, name);
    let files;
    try {
        files = await readdir(dir);
    } catch {
        continue;
    }
    const inputFile = files.find((f) => /^input\./i.test(f));
    const expectedFile = files.find((f) => /^expected\./i.test(f));
    if (!inputFile || !expectedFile) continue;

    const suffix = name.endsWith('_flat') ? 'flat' : 'photo';
    const routes = suffix === 'flat' ? ['flat'] : ['photo-masked', 'photo-unmasked'];

    const input = await loadInput(join(dir, inputFile));
    const expectedGray = await loadGray(join(dir, expectedFile));

    const inputThumb = await sharp(join(dir, inputFile)).rotate().resize({ height: 520 }).png().toBuffer();

    for (const route of routes) {
        const t0 = Date.now();
        let printed;
        try {
            printed = await renderOurs(route, input);
        } catch (err) {
            console.error(`${name} [${route}]: ${err.message}`);
            continue;
        }
        const ms = Date.now() - t0;

        const { layout, finalBinary } = printed;
        const pageW = layout.pageW;
        const pageH = layout.pageH;

        const oursInk = new Uint8Array(pageW * pageH);
        for (let i = 0; i < finalBinary.length; i++) oursInk[i] = finalBinary[i] === 0 ? 1 : 0;

        const exp = expectedIntoPage(expectedGray, pageW, pageH);

        const oursW = downscaleMask(oursInk, pageW, pageH, WORK_LONG);
        const expW = downscaleMask(exp.ink, pageW, pageH, WORK_LONG);

        // Both masks are normalised to the same working dims by construction.
        const m = {
            name,
            route,
            ms,
            page: `${pageW}x${pageH}`,
            coverage: { ours: inkFraction(oursW.mask), expected: inkFraction(expW.mask) },
            strokeWidth: {
                ours: strokeWidth(oursW.mask, oursW.w, oursW.h),
                expected: strokeWidth(expW.mask, expW.w, expW.h),
            },
            chamfer: chamfer(oursW.mask, expW.mask, oursW.w, oursW.h),
        };
        report.push(m);

        // visual: input | ours | expected | overlay
        const oursPng = await maskToPng(oursInk, pageW, pageH);
        const expPng = await maskToPng(exp.ink, pageW, pageH);

        const overlay = Buffer.alloc(oursW.w * oursW.h * 3);
        for (let i = 0; i < oursW.mask.length; i++) {
            const a = oursW.mask[i];
            const b = expW.mask[i];
            let r = 255, g = 255, bl = 255;
            if (a && b) { r = 0; g = 0; bl = 0; }
            else if (a) { r = 220; g = 30; bl = 30; }
            else if (b) { r = 30; g = 60; bl = 220; }
            overlay[i * 3] = r; overlay[i * 3 + 1] = g; overlay[i * 3 + 2] = bl;
        }
        const overlayPng = await sharp(overlay, {
            raw: { width: oursW.w, height: oursW.h, channels: 3 },
        }).png().toBuffer();

        await writeStrip(join(OUT, `${name}__${route}.png`), [inputThumb, oursPng, expPng, overlayPng]);
        console.log(`wrote ${name}__${route}.png`);
    }
}

console.log('\n=== METRICS ===');
for (const r of report) {
    console.log(
        `${r.name.padEnd(28)} ${r.route.padEnd(15)} ${String(r.ms).padStart(5)}ms  ` +
            `ink ours=${(r.coverage.ours * 100).toFixed(2)}% exp=${(r.coverage.expected * 100).toFixed(2)}%  ` +
            `width ours=${r.strokeWidth.ours.p90.toFixed(1)} exp=${r.strokeWidth.expected.p90.toFixed(1)}  ` +
            `chamfer ours->exp=${r.chamfer.oursToExpected.toFixed(1)} exp->ours=${r.chamfer.expectedToOurs.toFixed(1)}  ` +
            `hit(exp)=${(r.chamfer.expectedWithinTol * 100).toFixed(0)}%`
    );
}

await import('node:fs/promises').then((fs) => fs.writeFile(join(OUT, 'metrics.json'), JSON.stringify(report, null, 2)));
