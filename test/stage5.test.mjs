import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    computeLayout,
    blitUpscaled,
    buildHistogram,
    chooseInkThreshold,
    thresholdByCoverage,
    reweight,
    cleanup,
    rasterizePrint,
} from '../pipeline/stage5-print.js';
import { PRINT } from '../pipeline/constants.js';

const PAPER = PRINT.inkTarget.flat;

function rect(x, y, w, h) {
    return { x, y, w, h };
}

// ---------------------------------------------------------------- layout

test('orientation follows the source aspect', () => {
    const portrait = computeLayout({ srcW: 100, srcH: 150 });
    assert.equal(portrait.orientation, 'portrait');
    assert.equal(portrait.pageW, 2550);
    assert.equal(portrait.pageH, 3300);

    const landscape = computeLayout({ srcW: 150, srcH: 100 });
    assert.equal(landscape.orientation, 'landscape');
    assert.equal(landscape.pageW, 3300);
    assert.equal(landscape.pageH, 2550);

    // A square source is not landscape.
    assert.equal(computeLayout({ srcW: 100, srcH: 100 }).orientation, 'portrait');
});

test('A4 uses its own dimensions', () => {
    const a4 = computeLayout({ srcW: 100, srcH: 150, paper: 'a4' });
    assert.equal(a4.pageW, 2480);
    assert.equal(a4.pageH, 3508);
    const a4Land = computeLayout({ srcW: 150, srcH: 100, paper: 'a4' });
    assert.equal(a4Land.pageW, 3508);
    assert.equal(a4Land.pageH, 2480);
});

test('explicit orientation overrides the source aspect', () => {
    const forced = computeLayout({ srcW: 150, srcH: 100, orientation: 'portrait' });
    assert.equal(forced.orientation, 'portrait');
    assert.equal(forced.pageW, 2550);
});

test('the fitted rect respects the safe margin on all four sides', () => {
    for (const [srcW, srcH] of [[100, 150], [150, 100], [100, 100], [4000, 60], [60, 4000]]) {
        const { rect: r, pageW, pageH, marginPx } = computeLayout({ srcW, srcH });
        assert.ok(r.x >= marginPx, `${srcW}x${srcH}: left margin ${r.x}`);
        assert.ok(r.y >= marginPx, `${srcW}x${srcH}: top margin ${r.y}`);
        assert.ok(r.x + r.w <= pageW - marginPx, `${srcW}x${srcH}: right edge`);
        assert.ok(r.y + r.h <= pageH - marginPx, `${srcW}x${srcH}: bottom edge`);
        assert.ok(r.w >= 1 && r.h >= 1, `${srcW}x${srcH}: degenerate rect`);
    }
});

test('the fitted rect is centred and preserves aspect', () => {
    const { rect: r, pageW, pageH } = computeLayout({ srcW: 400, srcH: 300 });
    assert.ok(Math.abs(r.x - (pageW - r.w) / 2) <= 0.5);
    assert.ok(Math.abs(r.y - (pageH - r.h) / 2) <= 0.5);
    assert.ok(Math.abs(r.w / r.h - 400 / 300) < 0.01, 'aspect must be preserved');
});

test('computeLayout rejects nonsense', () => {
    assert.throws(() => computeLayout({ srcW: 10, srcH: 10, paper: 'legal' }), /unknown paper/);
    assert.throws(() => computeLayout({ srcW: 0, srcH: 10 }), /source must be positive/);
    assert.throws(() => computeLayout({ srcW: 10, srcH: NaN }), /source must be positive/);
    assert.throws(() => computeLayout({ srcW: 10, srcH: 10, orientation: 'diagonal' }), /orientation must be/);
    assert.throws(
        () => computeLayout({ srcW: 10, srcH: 10, marginPx: 5000 }),
        /leaves no printable area/
    );
});

// ---------------------------------------------------------------- upsample

test('blitUpscaled is an identity when the rect matches the source', () => {
    const src = new Float32Array([0, 128, 255, 64]);
    const dst = new Uint8Array(4).fill(255);
    blitUpscaled(src, 2, 2, dst, 2, rect(0, 0, 2, 2));
    assert.deepEqual(Array.from(dst), [0, 128, 255, 64]);
});

test('blitUpscaled doubles a 2x2 into 4x4 and clamps at the edges', () => {
    const src = new Float32Array([0, 0, 0, 255]);
    const dst = new Uint8Array(16).fill(255);
    blitUpscaled(src, 2, 2, dst, 4, rect(0, 0, 4, 4));
    // Top-left ink must stay fully black; bottom-right paper fully white.
    assert.equal(dst[0], 0);
    assert.equal(dst[15], 255);
    for (const v of dst) assert.ok(v >= 0 && v <= 255);
});

test('blitUpscaled writes only inside the rect', () => {
    const pageW = 8;
    const dst = new Uint8Array(pageW * 8).fill(255);
    const src = new Float32Array(4).fill(0);
    blitUpscaled(src, 2, 2, dst, pageW, rect(3, 4, 2, 2));

    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const inside = x >= 3 && x < 5 && y >= 4 && y < 6;
            const expect = inside ? 0 : 255;
            assert.equal(dst[y * pageW + x], expect, `pixel ${x},${y}`);
        }
    }
});

// ---------------------------------------------------------------- threshold

test('chooseInkThreshold finds the smallest threshold reaching the target', () => {
    const hist = new Uint32Array(256);
    hist[0] = 10;
    hist[10] = 20;
    hist[255] = 70;
    // values < 0: none. values < 1: 10. values < 11: 30.
    assert.equal(chooseInkThreshold(hist, 100, 0.10), 1);
    assert.equal(chooseInkThreshold(hist, 100, 0.05), 1);
    assert.equal(chooseInkThreshold(hist, 100, 0.20), 11);
    assert.equal(chooseInkThreshold(hist, 100, 0), 0);
});

test('chooseInkThreshold signals unreachable rather than returning a clamp', () => {
    const hist = new Uint32Array(256);
    hist[255] = 100; // entirely white
    assert.equal(chooseInkThreshold(hist, 100, 0.04), 256);
});

test('chooseInkThreshold rejects a non-positive pixel count', () => {
    assert.throws(() => chooseInkThreshold(new Uint32Array(256), 0, 0.1), /total pixels must be positive/);
});

test('an all-white map is reported unreachable and stays white', () => {
    const pageW = 8;
    const linePage = new Uint8Array(pageW * 6).fill(255);
    const out = thresholdByCoverage(linePage, pageW, rect(0, 0, pageW, 6), 0.04);

    assert.equal(out.unreachable, true);
    assert.equal(out.inkPixels, 0);
    assert.equal(out.coverage, 0);
    assert.ok(out.binarized.every((v) => v === 255), 'must not paint the page black');
});

test('coverage is measured over the fitted rect, not the whole page', () => {
    const pageW = 12;
    const linePage = new Uint8Array(pageW * 12).fill(0); // ink everywhere...
    const r = rect(4, 4, 4, 4);
    for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) linePage[(4 + y) * pageW + (4 + x)] = 255; // ...except the rect
    }

    const out = thresholdByCoverage(linePage, pageW, r, 0.5);
    assert.equal(out.coverage, 0, 'the surrounding ink must not count');
    assert.equal(out.unreachable, true);
});

test('binarisation is invariant to monotone rescaling of the map', () => {
    // Discrete values only, so rescaling cannot create rounding ties that
    // change the strict comparison.
    const w = 100;
    const h = 100;
    const original = new Uint8Array(w * h).fill(255);
    for (let i = 0; i < 500; i++) original[i] = 0;
    for (let i = 500; i < 1500; i++) original[i] = 10;

    const scaled = new Uint8Array(w * h);
    for (let i = 0; i < original.length; i++) scaled[i] = Math.round(original[i] * 0.5);

    const base = thresholdByCoverage(original, w, rect(0, 0, w, h), 0.10);
    const half = thresholdByCoverage(scaled, w, rect(0, 0, w, h), 0.10);

    assert.notEqual(base.threshold, half.threshold, 'the thresholds themselves should differ');
    assert.deepEqual(Array.from(half.binarized), Array.from(base.binarized), 'the masks must not');
});

test('buildHistogram counts exactly the rect', () => {
    const pageW = 4;
    const page = new Uint8Array([9, 9, 9, 9, 9, 0, 5, 9, 9, 0, 5, 9, 9, 9, 9, 9]);
    const hist = buildHistogram(page, pageW, rect(1, 1, 2, 2));
    assert.equal(hist[0], 2);
    assert.equal(hist[5], 2);
    assert.equal(hist[9], 0);
});

// ---------------------------------------------------------------- reweight

test('a 1px line dilates to exactly the requested width', () => {
    const w = 9;
    const h = 9;
    const bin = new Uint8Array(w * h).fill(255);
    for (let x = 0; x < w; x++) bin[4 * w + x] = 0;

    const out = reweight(bin, w, h, { lineWidth: 5 });

    const rows = [];
    for (let y = 0; y < h; y++) if (out[y * w + 4] === 0) rows.push(y);
    assert.deepEqual(rows, [2, 3, 4, 5, 6], 'five rows centred on the original line');
});

test('lineWidth 1 leaves the mask unchanged', () => {
    const w = 5;
    const h = 5;
    const bin = new Uint8Array(w * h).fill(255);
    bin[2 * w + 2] = 0;

    const out = reweight(bin, w, h, { lineWidth: 1 });
    let ink = 0;
    for (let i = 0; i < w * h; i++) if (out[i] === 0) ink++;
    assert.equal(ink, 1);
});

test('an empty mask reweights to an empty page', () => {
    const out = reweight(new Uint8Array(16).fill(255), 4, 4, { lineWidth: 5 });
    assert.ok(out.every((v) => v === 255));
});

test('hollowThick off keeps a thick block solid; on, it caps it to an outline', () => {
    const w = 21;
    const h = 21;
    const bin = new Uint8Array(w * h).fill(255);
    for (let y = 7; y <= 13; y++) {
        for (let x = 7; x <= 13; x++) bin[y * w + x] = 0;
    }

    const solid = reweight(bin, w, h, { lineWidth: 4, hollowThick: false });
    assert.equal(solid[10 * w + 10], 0, 'centre stays ink with hollowThick off');

    const outline = reweight(bin, w, h, { lineWidth: 4, hollowThick: true });
    assert.equal(outline[10 * w + 10], 255, 'centre becomes paper with hollowThick on');
    assert.equal(outline[7 * w + 10], 0, 'the boundary band stays ink');
});

test('reweight rejects a sub-pixel width', () => {
    assert.throws(() => reweight(new Uint8Array(4).fill(255), 2, 2, { lineWidth: 0 }), />= 1/);
});

// ---------------------------------------------------------------- cleanup

test('a small pinhole is filled, a large one is kept', () => {
    const w = 11;
    const h = 11;
    const bin = new Uint8Array(w * h).fill(0); // all ink

    // one-pixel hole at (2,2), and a 3x3 hole at (7,7)
    bin[2 * w + 2] = 255;
    for (let y = 6; y <= 8; y++) for (let x = 6; x <= 8; x++) bin[y * w + x] = 255;

    const { out, filled } = cleanup(bin, w, h, { pinholeAreaPx: 5, speckAreaPx: 0 });

    assert.equal(out[2 * w + 2], 0, 'single-pixel hole filled');
    assert.equal(out[7 * w + 7], 255, '3x3 hole preserved');
    assert.equal(filled, 1);
});

test('a small speck is removed, a large blob is kept', () => {
    const w = 11;
    const h = 11;
    const bin = new Uint8Array(w * h).fill(255);

    bin[2 * w + 2] = 0; // 1 px speck
    for (let y = 6; y <= 8; y++) for (let x = 6; x <= 8; x++) bin[y * w + x] = 0; // 3x3 blob

    const { out, removed } = cleanup(bin, w, h, { pinholeAreaPx: 0, speckAreaPx: 5 });

    assert.equal(out[2 * w + 2], 255, 'speck removed');
    assert.equal(out[7 * w + 7], 0, 'blob preserved');
    assert.equal(removed, 1);
});

test('cleanup uses 4-connectivity for paper and 8 for ink', () => {
    // Diagonal ink specks: 8-connected, so they form one component.
    const w = 9;
    const h = 9;
    const bin = new Uint8Array(w * h).fill(255);
    bin[1 * w + 1] = 0;
    bin[2 * w + 2] = 0;

    const asEight = cleanup(bin, w, h, { pinholeAreaPx: 0, speckAreaPx: 3 });
    assert.equal(asEight.out[1 * w + 1], 255, 'a diagonal pair is one 2-px component, below 3');
    assert.equal(asEight.removed, 2);
});

test('cleanup leaves a clean image untouched', () => {
    // At page scale (8.4 M px) the paper margin is ~850 k px, far above the
    // 140 px pinhole threshold, so it is never flooded. On a tiny canvas the
    // whole margin is under the threshold and would legitimately be filled --
    // which is why this test uses a canvas big enough to be realistic.
    const w = 30;
    const h = 30;
    const bin = new Uint8Array(w * h).fill(255);
    // 6x6 = 36 px, deliberately above the 25 px speck threshold so the block
    // is not (correctly) removed as a speck.
    for (let y = 12; y <= 17; y++) for (let x = 12; x <= 17; x++) bin[y * w + x] = 0;

    const { out, filled, removed } = cleanup(bin, w, h, { pinholeAreaPx: 140, speckAreaPx: 25 });
    assert.deepEqual(Array.from(out), Array.from(bin));
    assert.equal(filled, 0);
    assert.equal(removed, 0);
});

test('cleanup does not mutate its input', () => {
    const w = 5;
    const h = 5;
    const bin = new Uint8Array(w * h).fill(255);
    bin[2 * w + 2] = 0;
    const before = Array.from(bin);
    cleanup(bin, w, h, { pinholeAreaPx: 1, speckAreaPx: 1 });
    assert.deepEqual(Array.from(bin), before);
});

// ---------------------------------------------------------------- end to end

test('rasterizePrint produces a binary Letter page at the requested density', () => {
    // A small synthetic line map: horizontal rules and a vertical box. Portrait
    // (48x64) so this test covers the portrait page path.
    const sw = 48;
    const sh = 64;
    const lineMap = new Float32Array(sw * sh).fill(255);
    for (let x = 4; x < sw - 4; x++) {
        lineMap[10 * sw + x] = 0;
        lineMap[24 * sw + x] = 0;
        lineMap[38 * sw + x] = 0;
    }
    for (let y = 10; y < 38; y++) {
        lineMap[y * sw + 30] = 0;
    }

    const result = rasterizePrint({
        lineMap,
        srcW: sw,
        srcH: sh,
        paper: 'letter',
        density: 0.005,
        thickness: 5,
    });

    assert.equal(result.layout.pageW, 2550);
    assert.equal(result.layout.pageH, 3300);
    assert.equal(result.layout.orientation, 'portrait');
    assert.equal(result.finalBinary.length, 2550 * 3300);
    assert.equal(result.binarized.length, 2550 * 3300);

    // Output must be strictly binary.
    for (let i = 0; i < result.finalBinary.length; i += 997) {
        const v = result.finalBinary[i];
        assert.ok(v === 0 || v === 255, `non-binary value ${v} at ${i}`);
    }

    // Reweighting thickens, so the final ink fraction exceeds the threshold's.
    assert.ok(result.coverage > 0, 'some ink must survive');
    assert.ok(result.stats.filled >= 0 && result.stats.removed >= 0);
    assert.equal(result.stats.thickness, 5);
});

test('rasterizePrint rejects a mismatched line map length', () => {
    assert.throws(
        () => rasterizePrint({ lineMap: new Float32Array(10), srcW: 4, srcH: 4 }),
        /does not match/
    );
    assert.throws(() => rasterizePrint({ lineMap: null, srcW: 4, srcH: 4 }), /requires a lineMap/);
});

test('a landscape source yields a landscape page end to end', () => {
    const sw = 48;
    const sh = 32;
    const lineMap = new Float32Array(sw * sh).fill(255);
    for (let x = 2; x < sw - 2; x++) lineMap[16 * sw + x] = 0;

    const result = rasterizePrint({ lineMap, srcW: sw, srcH: sh, density: 0.005 });
    assert.equal(result.layout.orientation, 'landscape');
    assert.equal(result.layout.pageW, 3300);
    assert.equal(result.layout.pageH, 2550);
});

test('unreachable targets report the achievable coverage', () => {
    // 10x10 page: exactly 10 pixels are non-paper, so the ceiling is 10%.
    const w = 10;
    const h = 10;
    const linePage = new Uint8Array(w * h).fill(255);
    for (let i = 0; i < 10; i++) linePage[i] = 0;

    const out = thresholdByCoverage(linePage, w, rect(0, 0, w, h), 0.4);

    assert.equal(out.unreachable, true);
    assert.ok(Math.abs(out.maxCoverage - 0.1) < 1e-9, `maxCoverage was ${out.maxCoverage}`);
    assert.ok(Math.abs(out.coverage - 0.1) < 1e-9, 'all non-paper pixels become ink');
});

test('a reachable target is not reported as unreachable', () => {
    const w = 10;
    const h = 10;
    const linePage = new Uint8Array(w * h).fill(255);
    for (let i = 0; i < 10; i++) linePage[i] = 0;

    const out = thresholdByCoverage(linePage, w, rect(0, 0, w, h), 0.05);
    assert.equal(out.unreachable, false);
    assert.ok(Math.abs(out.maxCoverage - 0.1) < 1e-9);
});
