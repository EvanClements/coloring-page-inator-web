import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    SRGB_TO_LINEAR,
    linearToOklab,
    srgb8ToOklab,
    oklabDistanceSq,
    deltaE,
    DELTA_E_SCALE,
    rgbaToOklabPlanes,
} from '../pipeline/colour.js';

const near = (got, want, tol, label) => {
    assert.ok(
        Math.abs(got - want) <= tol,
        `${label}: got ${got}, want ${want} (tol ${tol})`
    );
};

/**
 * Reference OKLab values for the sRGB primaries, from Björn Ottosson's
 * published conversion tables. Tolerance covers their rounding, not ours.
 */
const PRIMARIES = [
    { name: 'red', rgb: [255, 0, 0], lab: [0.62796, 0.22486, 0.12585] },
    { name: 'green', rgb: [0, 255, 0], lab: [0.86644, -0.23389, 0.1795] },
    { name: 'blue', rgb: [0, 0, 255], lab: [0.45201, -0.03246, -0.31153] },
    { name: 'white', rgb: [255, 255, 255], lab: [1.0, 0.0, 0.0] },
    { name: 'black', rgb: [0, 0, 0], lab: [0.0, 0.0, 0.0] },
];

test('sRGB primaries convert to the reference OKLab values', () => {
    for (const { name, rgb, lab } of PRIMARIES) {
        const got = srgb8ToOklab(rgb[0], rgb[1], rgb[2]);
        near(got[0], lab[0], 5e-4, `${name} L`);
        near(got[1], lab[1], 5e-4, `${name} a`);
        near(got[2], lab[2], 5e-4, `${name} b`);
    }
});

test('linear light values are preserved: 0 maps to 0, 1 maps to 1', () => {
    const lab = linearToOklab(0, 0, 0, new Float32Array(3));
    near(lab[0], 0, 1e-8, 'black L');
    const white = linearToOklab(1, 1, 1, new Float32Array(3));
    near(white[0], 1, 1e-6, 'white L');
    near(white[1], 0, 1e-6, 'white a');
    near(white[2], 0, 1e-6, 'white b');
});

test('linearToOklab writes into the supplied scratch buffer', () => {
    const scratch = new Float32Array(3);
    const returned = linearToOklab(1, 0, 0, scratch);
    assert.equal(returned, scratch, 'must return the caller buffer');
    assert.ok(scratch[0] > 0);
});

test('sRGB LUT endpoints, monotonicity and the mid-grey value', () => {
    assert.equal(SRGB_TO_LINEAR.length, 256);
    assert.equal(SRGB_TO_LINEAR[0], 0);
    near(SRGB_TO_LINEAR[255], 1, 1e-6, 'white');
    near(SRGB_TO_LINEAR[128], 0.2159, 2e-3, 'mid grey');

    for (let i = 1; i < 256; i++) {
        assert.ok(
            SRGB_TO_LINEAR[i] > SRGB_TO_LINEAR[i - 1],
            `LUT not strictly increasing at ${i}`
        );
    }
});

test('distance is zero for identical colours and symmetric otherwise', () => {
    assert.equal(oklabDistanceSq(0.5, 0.1, -0.2, 0.5, 0.1, -0.2), 0);
    assert.equal(deltaE(0.5, 0.1, -0.2, 0.5, 0.1, -0.2), 0);

    const ab = deltaE(0.5, 0.1, -0.2, 0.7, 0.4, 0.05);
    const ba = deltaE(0.7, 0.4, 0.05, 0.5, 0.1, -0.2);
    near(ab, ba, 1e-9, 'symmetry');
    assert.ok(ab > 0);
});

test('deltaE scale maps 0.01 of raw L to one unit', () => {
    assert.equal(DELTA_E_SCALE, 100);
    near(deltaE(0.50, 0, 0, 0.51, 0, 0), 1, 1e-6, 'unit step');
    // The spec's merge threshold of 5 in these units is 0.05 raw.
    assert.ok(deltaE(0.50, 0, 0, 0.54, 0, 0) < 5, '0.04 raw must merge');
    assert.ok(deltaE(0.50, 0, 0, 0.56, 0, 0) > 5, '0.06 raw must not merge');
});

test('rgbaToOklabPlanes splits channels at full resolution', () => {
    const w = 2;
    const h = 2;
    // red, green / blue, white
    const rgba = new Uint8ClampedArray([
        255, 0, 0, 255,
        0, 255, 0, 255,
        0, 0, 255, 255,
        255, 255, 255, 255,
    ]);
    const { L, a, b } = rgbaToOklabPlanes(rgba, w, h);

    assert.equal(L.length, w * h);
    assert.equal(a.length, w * h);
    assert.equal(b.length, w * h);

    near(L[0], 0.62796, 5e-4, 'red L');
    near(L[1], 0.86644, 5e-4, 'green L');
    near(L[2], 0.45201, 5e-4, 'blue L');
    near(L[3], 1.0, 1e-4, 'white L');

    // Alpha is ignored: an opaque and a transparent white must agree.
    const transparent = new Uint8ClampedArray([255, 255, 255, 0]);
    const t = rgbaToOklabPlanes(transparent, 1, 1);
    near(t.L[0], 1.0, 1e-4, 'transparent white L');
});

test('perceptually distinct logo colours stay apart in OKLab', () => {
    // Two greens that an sRGB Euclidean metric would call close but are not.
    const a1 = srgb8ToOklab(0, 128, 0);
    const b1 = srgb8ToOklab(0, 160, 0);
    const d = deltaE(a1[0], a1[1], a1[2], b1[0], b1[1], b1[2]);
    assert.ok(Number.isFinite(d) && d > 0, `expected a finite positive distance, got ${d}`);
});
