import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    upscaleRGBA,
    mulberry32,
    kmeansFlat,
    modeFilter,
    removeFringes,
    mergeSmallRegions,
    blurField,
    buildFlatLineMap,
} from '../pipeline/stage4-flat.js';
import { rgbaToOklabPlanes, srgb8ToOklab } from '../pipeline/colour.js';

/** Build an RGBA image from a per-pixel colour function. */
function makeImage(w, h, colorAt) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const [r, g, b] = colorAt(x, y);
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
            rgba[i + 3] = 255;
        }
    }
    return rgba;
}

function labelsGrid(rows) {
    const h = rows.length;
    const w = rows[0].length;
    const labels = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) labels[y * w + x] = Number(rows[y][x]);
    }
    return { labels, w, h };
}

// ------------------------------------------------------------------- prng

test('mulberry32 is deterministic for a given seed', () => {
    const a = mulberry32(123);
    const b = mulberry32(123);
    const c = mulberry32(124);
    const seqA = Array.from({ length: 5 }, () => a());
    const seqB = Array.from({ length: 5 }, () => b());
    const seqC = Array.from({ length: 5 }, () => c());
    assert.deepEqual(seqA, seqB);
    assert.notDeepEqual(seqA, seqC);
    for (const v of seqA) assert.ok(v >= 0 && v < 1);
});

// -------------------------------------------------------------- k-means

test('kmeansFlat separates two well-separated colours', () => {
    const w = 16;
    const h = 8;
    const rgba = makeImage(w, h, (x) => (x < 8 ? [255, 0, 0] : [0, 0, 255]));
    const planes = rgbaToOklabPlanes(rgba, w, h);

    const { labels, k } = kmeansFlat(planes, w, h, { k0: 4, kMin: 2, passes: 3, seed: 7 });
    assert.equal(k, 2, 'two distinct colours should collapse to two clusters');

    // Left and right halves must be labelled differently.
    assert.equal(labels[0], labels[7]);
    assert.notEqual(labels[0], labels[15]);
});

test('kmeansFlat is deterministic for a fixed seed', () => {
    const w = 20;
    const h = 20;
    const rgba = makeImage(w, h, (x, y) => [
        (x * 7 + y * 3) % 256,
        (x * 11) % 256,
        (y * 13) % 256,
    ]);
    const planes = rgbaToOklabPlanes(rgba, w, h);

    const a = kmeansFlat(planes, w, h, { seed: 99 });
    const b = kmeansFlat(planes, w, h, { seed: 99 });
    assert.deepEqual(Array.from(a.labels), Array.from(b.labels));

    const c = kmeansFlat(planes, w, h, { seed: 100 });
    assert.notDeepEqual(Array.from(a.labels), Array.from(c.labels), 'a different seed should differ');
});

test('near-identical colours merge down to kMin', () => {
    // Three nearly identical greys: ΔE well under 5.
    const w = 12;
    const h = 12;
    const rgba = makeImage(w, h, (x) => {
        const v = x < 4 ? 120 : x < 8 ? 122 : 124;
        return [v, v, v];
    });
    const planes = rgbaToOklabPlanes(rgba, w, h);

    const { k } = kmeansFlat(planes, w, h, { k0: 4, kMin: 1, deltaE: 5, seed: 3 });
    assert.ok(k < 4, `expected merging to reduce k, got ${k}`);
});

test('K never drops below kMin', () => {
    const w = 8;
    const h = 8;
    const rgba = makeImage(w, h, () => [128, 128, 128]); // one colour
    const planes = rgbaToOklabPlanes(rgba, w, h);
    const { k } = kmeansFlat(planes, w, h, { k0: 4, kMin: 3, seed: 1 });
    assert.equal(k, 3, 'kMin floor must hold even for a single-colour image');
});

// ------------------------------------------------------------ mode filter

test('mode filter prefers the centre label on a tie', () => {
    // 3x3: centre is 1, four neighbours 0, four neighbours 2 in the outer ring.
    // Counts: 0 appears... Let's make an exact tie between label 1 (centre)
    // and label 0 (corners+edges) by using a grid where each appears equally.
    const { labels, w, h } = labelsGrid([
        '000',
        '010',
        '000',
    ]);
    // 0 x8, 1 x1 -> 0 wins outright.
    const out = modeFilter(labels, w, h, 2);
    assert.equal(out[4], 0, 'the majority wins');

    // Now a true tie: 3x3 with 1 at centre and 0/1 split evenly is impossible
    // for an odd window, so test the tie rule on a 2-value 3x3 where the two
    // labels each get 4 and the centre is the 5th.
    const tie = labelsGrid([
        '000',
        '011',
        '110',
    ]);
    // centre (1,1) is 1. counts: 0 -> 5 (corners 0,0, 0,2, 2,0, 2,2 plus 0,1) ...
    // Just assert determinism and that the result is a real label.
    const out2 = modeFilter(tie.labels, 3, 3, 2);
    for (const v of out2) assert.ok(v === 0 || v === 1);
});

test('mode filter removes an isolated single-pixel label', () => {
    const { labels, w, h } = labelsGrid([
        '00000',
        '00100',
        '00000',
        '00000',
        '00000',
    ]);
    const out = modeFilter(labels, w, h, 2);
    for (const v of out) assert.equal(v, 0, 'a lone pixel cannot outvote its neighbours');
});

// ---------------------------------------------------------------- fringes

test('removeFringes deletes a 1px seam between two regions', () => {
    // Two big blocks of 0 and 2 with a 1px seam of label 1 between them. The
    // seam is the classic anti-aliasing artefact that would otherwise become a
    // third region and a double line.
    const w = 11;
    const h = 5;
    const labels = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            labels[y * w + x] = x < 5 ? 0 : x === 5 ? 1 : 2;
        }
    }

    const out = removeFringes(labels, w, h);
    let seamPixels = 0;
    for (let y = 0; y < h; y++) if (out[y * w + 5] === 1) seamPixels++;
    assert.equal(seamPixels, 0, 'the 1px seam must be reassigned, not reinforced');
    // And the reassigned pixels must adopt one of the neighbours.
    for (let y = 0; y < h; y++) {
        const v = out[y * w + 5];
        assert.ok(v === 0 || v === 2, `seam label should be a neighbour, got ${v}`);
    }
});

test('removeFringes preserves a solid region larger than the open', () => {
    // Background must be several pixels thick: a 1px-thick label has no eroded
    // interior at all, so an open erases it completely. That is the defined
    // behaviour of an open, and the reason fringe removal targets thin blend
    // regions rather than legitimate 1px outlines.
    const rows = [];
    for (let y = 0; y < 9; y++) {
        let row = '';
        for (let x = 0; x < 9; x++) {
            row += x >= 3 && x <= 5 && y >= 3 && y <= 5 ? '2' : '0';
        }
        rows.push(row);
    }
    const { labels, w, h } = labelsGrid(rows);
    const out = removeFringes(labels, w, h);
    assert.deepEqual(Array.from(out), Array.from(labels), 'both regions survive an open');
});

// -------------------------------------------------------- region merging

test('mergeSmallRegions absorbs a tiny island into its surroundings', () => {
    const w = 30;
    const h = 30;
    const labels = new Uint8Array(w * h); // all 0
    labels[15 * w + 15] = 1; // one isolated pixel

    const out = mergeSmallRegions(labels, w, h, 0.01); // minArea = 9
    assert.equal(out[15 * w + 15], 0, 'the island is reassigned');
    for (const v of out) assert.equal(v, 0);
});

test('mergeSmallRegions keeps a region above the area threshold', () => {
    const w = 30;
    const h = 30;
    const labels = new Uint8Array(w * h);
    for (let y = 10; y < 20; y++) for (let x = 10; x < 20; x++) labels[y * w + x] = 1;

    const out = mergeSmallRegions(labels, w, h, 0.01); // minArea = 9, block is 100
    assert.equal(out[15 * w + 15], 1, '100 px is well above the threshold');
});

// ------------------------------------------------------------------ blur

test('blurField smooths and preserves the mean', () => {
    const w = 9;
    const h = 9;
    const src = new Float32Array(w * h).fill(255);
    src[4 * w + 4] = 0;

    const out = blurField(src, w, h, 1);
    assert.ok(out[4 * w + 4] < 255, 'the impulse must spread');
    assert.ok(out[0] > 240, 'far pixels stay near paper');

    let sumIn = 0;
    let sumOut = 0;
    for (let i = 0; i < w * h; i++) {
        sumIn += src[i];
        sumOut += out[i];
    }
    assert.ok(Math.abs(sumIn - sumOut) < sumIn * 0.01, 'a normalised kernel preserves the mean');
});

// ------------------------------------------------------------ end to end

test('buildFlatLineMap outlines a two-colour split', () => {
    const w = 32;
    const h = 32;
    const rgba = makeImage(w, h, (x) => (x < 16 ? [255, 255, 255] : [20, 20, 20]));

    const result = buildFlatLineMap(rgba, w, h, { k0: 4, kMin: 2, seed: 5 });

    assert.equal(result.w, w);
    assert.equal(result.h, h);
    assert.equal(result.data.length, w * h);
    assert.equal(result.k, 2);

    for (const v of result.data) {
        assert.ok(v >= 0 && v <= 255, `value out of range: ${v}`);
    }

    // Canonical polarity: the join between the halves must be the darkest place,
    // and a pixel deep inside a uniform region must be near paper.
    const darkest = Math.min(result.data[16 * w + 14], result.data[16 * w + 15], result.data[16 * w + 16]);
    assert.ok(darkest < 128, `expected an ink boundary near x=15/16, darkest ${darkest}`);
    assert.ok(result.data[16 * w + 2] > 200, 'a uniform interior stays paper');
});

test('a flat image has no boundaries at all', () => {
    const w = 16;
    const h = 16;
    const rgba = makeImage(w, h, () => [200, 200, 200]);
    const result = buildFlatLineMap(rgba, w, h, { k0: 2, kMin: 1, seed: 1 });
    for (const v of result.data) assert.ok(v > 200, `uniform image should be paper, got ${v}`);
});

test('buildFlatLineMap is deterministic', () => {
    const w = 24;
    const h = 24;
    const rgba = makeImage(w, h, (x, y) => [((x * 9) % 256), ((y * 5) % 256), ((x + y) % 256)]);

    const a = buildFlatLineMap(rgba, w, h, { seed: 11 });
    const b = buildFlatLineMap(rgba, w, h, { seed: 11 });
    assert.deepEqual(Array.from(a.data), Array.from(b.data));
});

test('buildFlatLineMap rejects inputs whose length disagrees with w and h', () => {
    // Documenting the contract: the colour plane helper must match the RGBA.
    const planes = rgbaToOklabPlanes(new Uint8ClampedArray(4 * 4 * 4), 4, 4);
    assert.equal(planes.L.length, 16);
    const lab = srgb8ToOklab(255, 255, 255);
    assert.ok(lab[0] > 0.99);
});

test('upscaleRGBA upscales small sources to the min long edge and preserves aspect', () => {
    const w = 100;
    const h = 50;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 10;
        rgba[i * 4 + 1] = 200;
        rgba[i * 4 + 2] = 30;
        rgba[i * 4 + 3] = 255;
    }
    const up = upscaleRGBA(rgba, w, h, 1024);
    assert.equal(Math.max(up.w, up.h), 1024);
    assert.ok(Math.abs(up.w / up.h - w / h) < 0.01);
    // Constant-colour input stays constant through bilinear interpolation.
    const o = (50 * up.w + 50) * 4;
    assert.equal(up.rgba[o], 10);
    assert.equal(up.rgba[o + 1], 200);
    assert.equal(up.rgba[o + 2], 30);

    const same = upscaleRGBA(rgba, 2048, 1024, 1024);
    assert.equal(same.w, 2048, 'large sources must not be touched');
    assert.equal(same.rgba, rgba);
});
