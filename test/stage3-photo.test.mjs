import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    roundUpToMultiple,
    fitLineDims,
    paddedDims,
    resampleToCHW,
    resampleField,
    activate,
    maskGuard,
    compositeOnWhite,
    polarityInverted,
    runSegmentation,
    runLineExtraction,
    normalizeLocalContrast,
    boxBlurField,
    GUARD_REASONS,
} from '../pipeline/stage3-photo.js';
import { PHOTO } from '../pipeline/constants.js';

/** Fake ORT: a Tensor wrapper and a session whose run() returns a fixed field. */
function fakeOrt(outputFor) {
    let lastInput = null;
    const ort = {
        Tensor: class {
            constructor(type, data, dims) {
                this.type = type;
                this.data = data;
                this.dims = dims;
                lastInput = { type, data, dims };
            }
        },
    };
    const session = {
        inputNames: ['input'],
        outputNames: ['output'],
        async run(feeds) {
            assert.ok(feeds.input, 'the feed must use the declared input name');
            // The output must match the dims the caller resized to, exactly as
            // ORT's dynamic-shape output does. A fixed-size fake would let a
            // dimension bug pass unnoticed.
            const [, , dh, dw] = lastInput.dims;
            const data = typeof outputFor === 'function' ? outputFor(dw, dh) : outputFor;
            assert.equal(data.length, dw * dh, 'fake output must match the requested dims');
            return { output: { data, dims: [1, 1, dh, dw] } };
        },
    };
    return { ort, session, getLastInput: () => lastInput };
}

// ------------------------------------------------------------- geometry

test('roundUpToMultiple rounds up to the model multiple', () => {
    assert.equal(roundUpToMultiple(1, 32), 32);
    assert.equal(roundUpToMultiple(32, 32), 32);
    assert.equal(roundUpToMultiple(33, 32), 64);
    assert.equal(roundUpToMultiple(1024, 32), 1024);
    assert.equal(PHOTO.dimMultiple, 32);
});

test('fitLineDims preserves aspect exactly; paddedDims rounds up to 32', () => {
    const landscape = fitLineDims(4000, 3000, 1024);
    assert.equal(landscape.w, 1024);
    assert.ok(Math.abs(landscape.w / landscape.h - 4 / 3) < 0.002, 'aspect preserved');

    // The real case from the device log: 480x675 must stay 480x675, not 480x704.
    const device = fitLineDims(480, 675, 1024);
    assert.deepEqual(device, { w: 480, h: 675 });

    // Padding to the model multiple must not change the content dimensions.
    assert.deepEqual(paddedDims(480, 675), { w: 480, h: 704 });
    assert.deepEqual(paddedDims(480, 672), { w: 480, h: 672 });

    // Never upscales a small image.
    assert.deepEqual(fitLineDims(100, 80, 1024), { w: 100, h: 80 });
});

// ----------------------------------------------------------- preprocessing

test('unit preprocessing is x/255 and channel order is RGB CHW', () => {
    // 1x1 image, one red pixel.
    const rgba = new Uint8ClampedArray([255, 0, 0, 255]);
    const chw = resampleToCHW(rgba, 1, 1, 1, 1, 'unit');
    assert.equal(chw.length, 3);
    assert.equal(chw[0], 1, 'R plane');
    assert.equal(chw[1], 0, 'G plane');
    assert.equal(chw[2], 0, 'B plane');
});

test('isnet preprocessing is (x-128)/256, not unit', () => {
    const rgba = new Uint8ClampedArray([128, 128, 128, 255]);
    const isnet = resampleToCHW(rgba, 1, 1, 1, 1, 'isnet');
    assert.equal(isnet[0], 0, '128 maps to 0 under isnet preprocessing');

    const unit = resampleToCHW(rgba, 1, 1, 1, 1, 'unit');
    assert.ok(Math.abs(unit[0] - 128 / 255) < 1e-6);
});

test('resampleToCHW stretches to the requested size and stays in range', () => {
    const w = 4;
    const h = 2;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 200;
        rgba[i * 4 + 1] = 100;
        rgba[i * 4 + 2] = 50;
        rgba[i * 4 + 3] = 255;
    }
    const chw = resampleToCHW(rgba, w, h, 64, 64, 'unit');
    assert.equal(chw.length, 3 * 64 * 64);
    for (const v of chw) assert.ok(v >= 0 && v <= 1, `out of range: ${v}`);
});

test('resampleField interpolates a single channel', () => {
    const src = new Float32Array([0, 1, 1, 0]);
    const out = resampleField(src, 2, 2, 4, 4);
    assert.equal(out.length, 16);
    for (const v of out) assert.ok(v >= 0 && v <= 1);
});

// ------------------------------------------------------------ activation

test('activate clamps an already-sigmoided field and reports no sigmoid', () => {
    const { data, appliedSigmoid } = activate(new Float32Array([0.2, 0.5, 0.9]));
    assert.equal(appliedSigmoid, false);
    assert.ok(Math.abs(data[0] - 0.2) < 1e-6);
});

test('activate applies a sigmoid when values fall outside [0,1]', () => {
    const { data, appliedSigmoid } = activate(new Float32Array([-2, 0, 2]));
    assert.equal(appliedSigmoid, true);
    assert.ok(data[0] > 0 && data[0] < 0.5);
    assert.ok(Math.abs(data[1] - 0.5) < 1e-6);
    assert.ok(data[2] > 0.5 && data[2] < 1);
});

test('activate turns non-finite values into 0 rather than crashing', () => {
    const { data } = activate(new Float32Array([0.5, NaN]));
    assert.equal(data[0], 0.5);
    assert.ok(Number.isFinite(data[1]));
});

// ------------------------------------------------------------- mask guard

test('maskGuard accepts a normal matte', () => {
    const g = maskGuard(new Float32Array([0.1, 0.5, 0.9]));
    assert.equal(g.usable, true);
    assert.equal(g.reason, null);
});

test('maskGuard rejects an all-foreground matte, an all-background one, and non-finite values', () => {
    const fg = maskGuard(new Float32Array(4).fill(1));
    assert.equal(fg.usable, false);
    assert.equal(fg.reason, GUARD_REASONS.ALL_FOREGROUND);

    const bg = maskGuard(new Float32Array(4).fill(0));
    assert.equal(bg.usable, false);
    assert.equal(bg.reason, GUARD_REASONS.ALL_BACKGROUND);

    const bad = maskGuard(new Float32Array([0.5, NaN, 0.2]));
    assert.equal(bad.usable, false);
    assert.equal(bad.reason, GUARD_REASONS.NON_FINITE);
});

// --------------------------------------------------------------- composite

test('compositeOnWhite turns masked-out pixels white and keeps the subject', () => {
    const rgba = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255]);
    const mask = new Float32Array([1, 0]); // first pixel subject, second background

    const out = compositeOnWhite(rgba, 2, 1, mask, 2, 1);
    assert.equal(out[0], 0, 'subject stays');
    assert.equal(out[4], 255, 'background becomes paper');
    assert.equal(out[7], 255, 'alpha is opaque');
});

test('compositeOnWhite resamples a smaller matte up to the photo', () => {
    const rgba = new Uint8ClampedArray(16 * 4).fill(0);
    const mask = new Float32Array([0.5]);
    const out = compositeOnWhite(rgba, 4, 4, mask, 1, 1);
    for (let i = 0; i < 16; i++) {
        assert.ok(Math.abs(out[i * 4] - 128) < 4, `expected ~128, got ${out[i * 4]}`);
    }
});

// ---------------------------------------------------------------- polarity

test('polarityInverted uses the overall majority, not the border', () => {
    const w = 5;
    const h = 5;
    // Mostly paper (light) with a few ink pixels at the border -> canonical.
    const mostlyPaper = new Float32Array(w * h).fill(1);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) mostlyPaper[y * w + x] = 0;
    assert.equal(polarityInverted(mostlyPaper, w, h), false);

    // Mostly dark -> needs inverting. This is the case the border heuristic got
    // wrong: content across the top edge made the border darker than overall.
    const mostlyDark = new Float32Array(w * h).fill(0.1);
    for (let x = 0; x < w; x++) mostlyDark[x] = 0.9;
    assert.equal(polarityInverted(mostlyDark, w, h), true);
});

// ---------------------------------------------------------------- runners

test('runSegmentation returns a mask for a normal output', async () => {
    const w = 8;
    const h = 8;
    const rgba = new Uint8ClampedArray(w * h * 4).fill(128);
    const { ort, session } = fakeOrt((dw, dh) => {
        const out = new Float32Array(dw * dh);
        for (let i = 0; i < out.length; i++) out[i] = i % 2 ? 0.8 : 0.2;
        return out;
    });

    const row = { inputEdge: 4, preprocess: 'unit', outputActivation: 'sigmoid' };
    const result = await runSegmentation(ort, session, rgba, w, h, row);

    assert.equal(result.edge, 4);
    assert.equal(result.guard.usable, true);
    assert.ok(result.mask instanceof Float32Array);
    assert.equal(result.mask.length, 16, 'mask matches the model input edge squared');
});

test('runSegmentation returns a null mask when the guard trips, not an error', async () => {
    const rgba = new Uint8ClampedArray(8 * 8 * 4).fill(128);
    const { ort, session } = fakeOrt((dw, dh) => new Float32Array(dw * dh).fill(1)); // all foreground

    const row = { inputEdge: 4, preprocess: 'unit', outputActivation: 'sigmoid' };
    const result = await runSegmentation(ort, session, rgba, 8, 8, row);

    assert.equal(result.guard.usable, false);
    assert.equal(result.mask, null, 'a guarded-out mask becomes "skip masking"');
});

test('runLineExtraction returns a canonical line map and inverts if needed', async () => {
    // Mostly dark field (a tiny bright patch in the middle) -> invert.
    const { ort, session } = fakeOrt((dw, dh) => {
        const f = new Float32Array(dw * dh).fill(0);
        for (let y = 14; y < 18; y++) for (let x = 14; x < 18; x++) f[y * dw + x] = 1;
        return f;
    });
    // 32x32 so the content is already a model multiple and there is no padding
    // for the fake to have to imitate.
    const rgba = new Uint8ClampedArray(32 * 32 * 4).fill(128);

    const result = await runLineExtraction(ort, session, rgba, 32, 32, null, 0);

    assert.equal(result.inverted, true, 'a dark frame must be detected and inverted');
    assert.deepEqual({ w: result.w, h: result.h }, fitLineDims(32, 32, 1024));
    // After inversion the border becomes paper and the interior becomes ink.
    assert.ok(result.data[0] > 200, 'dark pixels become paper after inversion');
    assert.ok(result.data[result.w * 16 + 16] < 50, 'the bright patch becomes ink after inversion');
});

test('resampleToCHW pads with white rather than stretching the content', () => {
    // 2x2 all-black image into 4x4 content padded to 8x8.
    const rgba = new Uint8ClampedArray(2 * 2 * 4).fill(0);
    const chw = resampleToCHW(rgba, 2, 2, 4, 4, 'unit', 8, 8);

    const n = 8 * 8;
    // Content cell at (0,0) is black (0); a cell in the padding is white (1).
    assert.equal(chw[0], 0, 'content stays black');
    assert.equal(chw[6 * 8 + 6], 1, 'padding is white paper');
    assert.equal(chw[2 * n + 6 * 8 + 6], 1, 'white in every channel');
});

test('normalizeLocalContrast boosts faint regions relative to strong ones', () => {
    // 64x64: left half has a strong dark line, right half a faint one.
    const w = 64;
    const h = 64;
    const field = new Float32Array(w * h).fill(255);
    for (let y = 0; y < h; y++) {
        field[y * w + 10] = 20; // strong ink
        field[y * w + 50] = 200; // faint ink
    }
    const out = normalizeLocalContrast(field, w, h, { radiusFrac: 0.1, eps: 0.01 });
    assert.equal(out.length, field.length);
    // The faint line becomes much darker (closer to ink = 0) while paper stays paper.
    assert.ok(out[0 * w + 50] < field[0 * w + 2], 'faint line should be lifted');
    assert.ok(out[2 * w + 2] > 200, 'plain paper should stay light');
    for (const v of out) assert.ok(v >= 0 && v <= 255);
});

test('normalizeLocalContrast is a no-op on an all-paper field', () => {
    const w = 16;
    const h = 16;
    const out = normalizeLocalContrast(new Float32Array(w * h).fill(255), w, h, { radiusFrac: 0.1 });
    for (const v of out) assert.equal(v, 255, 'no ink means no change');
});

test('boxBlurField preserves a constant field', () => {
    const w = 8;
    const h = 8;
    const src = new Float32Array(w * h).fill(7);
    const out = boxBlurField(src, w, h, 2);
    for (const v of out) assert.ok(Math.abs(v - 7) < 1e-5);
});
