import { test } from 'node:test';
import assert from 'node:assert/strict';

import { edtSquared, edt, signedDistance } from '../pipeline/edt.js';

/** Deterministic LCG so a failing case is reproducible. */
function lcg(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

/** Reference implementation: O(n^2) squared distance to nearest feature. */
function bruteSquared(feature, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let best = Infinity;
            for (let yy = 0; yy < h; yy++) {
                for (let xx = 0; xx < w; xx++) {
                    if (!feature[yy * w + xx]) continue;
                    const d = (x - xx) * (x - xx) + (y - yy) * (y - yy);
                    if (d < best) best = d;
                }
            }
            out[y * w + x] = best;
        }
    }
    return out;
}

function grid(rows) {
    const h = rows.length;
    const w = rows[0].length;
    const f = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) f[y * w + x] = rows[y][x] === '#' ? 1 : 0;
    }
    return { f, w, h };
}

test('edtSquared equals brute force on random grids', () => {
    const rand = lcg(12345);
    for (const [w, h] of [[1, 1], [1, 7], [7, 1], [5, 3], [11, 9], [16, 16]]) {
        for (let trial = 0; trial < 25; trial++) {
            const f = new Uint8Array(w * h);
            let any = false;
            for (let i = 0; i < w * h; i++) {
                f[i] = rand() < 0.25 ? 1 : 0;
                any = any || f[i] === 1;
            }
            if (!any) continue;

            const got = edtSquared(f, w, h);
            const want = bruteSquared(f, w, h);
            for (let i = 0; i < w * h; i++) {
                assert.equal(
                    got[i],
                    want[i],
                    `${w}x${h} trial ${trial} index ${i}: got ${got[i]} want ${want[i]}`
                );
            }
        }
    }
});

test('edtSquared on a single feature pixel is exact Euclidean, not chamfer', () => {
    const { f, w, h } = grid([
        '#....',
        '.....',
        '.....',
        '.....',
        '.....',
    ]);
    const d = edtSquared(f, w, h);
    // (4,4) is 4 across and 4 down: 32. A 3-4 chamfer would give 24.
    assert.equal(d[4 * w + 4], 32);
    assert.equal(d[0], 0);
    // (3,4) -> 9 + 16 = 25
    assert.equal(d[4 * w + 3], 25);
});

test('edtSquared with no feature returns the documented sentinel everywhere', () => {
    const w = 4;
    const h = 3;
    const empty = new Uint8Array(w * h);
    const d = edtSquared(empty, w, h);
    const maxD = (w + h) * (w + h);
    for (let i = 0; i < w * h; i++) assert.equal(d[i], maxD);
});

test('edtSquared with every pixel a feature is all zeros', () => {
    const w = 5;
    const h = 4;
    const full = new Uint8Array(w * h).fill(1);
    const d = edtSquared(full, w, h);
    for (let i = 0; i < w * h; i++) assert.equal(d[i], 0);
});

test('edt is the square root of edtSquared', () => {
    const { f, w, h } = grid([
        '..#..',
        '.....',
        '..#..',
    ]);
    const sq = edtSquared(f, w, h);
    const d = edt(f, w, h);
    for (let i = 0; i < w * h; i++) {
        assert.ok(Math.abs(d[i] - Math.sqrt(sq[i])) < 1e-6);
    }
});

test('signedDistance is positive inside ink and negative outside', () => {
    const { f, w, h } = grid([
        '...',
        '.#.',
        '...',
    ]);
    const s = signedDistance(f, w, h);

    // Centre ink: nearest paper is one step away.
    assert.ok(Math.abs(s[1 * w + 1] - 1) < 1e-6, `centre was ${s[1 * w + 1]}`);
    // Corner paper: nearest ink is the diagonal, sqrt(2) away.
    assert.ok(Math.abs(s[0] + Math.SQRT2) < 1e-6, `corner was ${s[0]}`);
    // Edge-neighbour paper: one step away.
    assert.ok(Math.abs(s[1 * w + 0] + 1) < 1e-6);
});

test('signedDistance supports the stage-5 keep rule: 1px line dilates to W', () => {
    // A single horizontal ink row in a tall grid.
    const w = 7;
    const h = 7;
    const inkRow = 3;
    const ink = new Uint8Array(w * h);
    for (let x = 0; x < w; x++) ink[inkRow * w + x] = 1;

    const s = signedDistance(ink, w, h);

    const W = 5;
    const r = -(W - 1) / 2; // keep when s >= -2

    // Interior column, well away from the grid edges.
    const x = 3;
    const keptRows = [];
    for (let y = 0; y < h; y++) {
        if (s[y * w + x] >= r) keptRows.push(y);
    }

    assert.equal(keptRows.length, W, `expected ${W} kept rows, got ${keptRows}`);
    assert.deepEqual(keptRows, [1, 2, 3, 4, 5]);
});
