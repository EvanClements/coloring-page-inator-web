/**
 * Exact Euclidean distance transform (Felzenszwalb & Huttenlocher, 2012).
 *
 * Separable: one 1-D squared-distance transform per column, then per row.
 * Unlike a chamfer/3-4 approximation this has no diagonal bias, which matters
 * because Stage 5 uses these distances to set line width — a biased transform
 * makes horizontal strokes measurably thinner than diagonal ones.
 *
 * All functions are pure: typed arrays in, typed arrays out. No DOM.
 */

/**
 * Sentinel for "no feature on this line". Chosen as the largest distance that
 * can actually occur in the grid, so it is never closer than a real feature but
 * stays finite — Infinity produces NaN in the parabola-intersection division.
 */
function maxDistanceSquared(w, h) {
    return (w + h) * (w + h);
}

/**
 * 1-D squared distance transform of `f` into `d`.
 * `v` and `z` are caller-provided scratch of length >= n and n + 1.
 */
function edt1d(f, n, d, v, z) {
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;

    for (let q = 1; q < n; q++) {
        let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        while (s <= z[k]) {
            k--;
            s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        }
        k++;
        v[k] = q;
        z[k] = s;
        z[k + 1] = Infinity;
    }

    k = 0;
    for (let q = 0; q < n; q++) {
        while (z[k + 1] < q) k++;
        const dq = q - v[k];
        d[q] = dq * dq + f[v[k]];
    }
}

/**
 * Squared Euclidean distance from every pixel to the nearest feature pixel.
 *
 * @param {Uint8Array|Uint8ClampedArray} feature non-zero = feature
 * @param {number} w
 * @param {number} h
 * @returns {Float32Array} squared distances, length w*h. All `maxD` when the
 *   image contains no feature at all.
 */
export function edtSquared(feature, w, h) {
    const n = w * h;
    const maxD = maxDistanceSquared(w, h);
    const f = new Float32Array(n);

    let any = false;
    for (let i = 0; i < n; i++) {
        if (feature[i]) {
            f[i] = 0;
            any = true;
        } else {
            f[i] = maxD;
        }
    }

    const out = new Float32Array(n);
    if (!any) {
        out.fill(maxD);
        return out;
    }

    const len = w > h ? w : h;
    const line = new Float32Array(len);
    const dline = new Float32Array(len);
    const v = new Int32Array(len);
    const z = new Float32Array(len + 1);

    // Columns first: distance along y for each x.
    for (let x = 0; x < w; x++) {
        for (let y = 0; y < h; y++) line[y] = f[y * w + x];
        edt1d(line, h, dline, v, z);
        for (let y = 0; y < h; y++) f[y * w + x] = dline[y];
    }

    // Then rows: add the horizontal contribution.
    for (let y = 0; y < h; y++) {
        const base = y * w;
        for (let x = 0; x < w; x++) line[x] = f[base + x];
        edt1d(line, w, dline, v, z);
        for (let x = 0; x < w; x++) {
            const d = dline[x];
            out[base + x] = d > maxD ? maxD : d;
        }
    }

    return out;
}

/**
 * Euclidean distance (not squared) to the nearest feature pixel.
 * @returns {Float32Array}
 */
export function edt(feature, w, h) {
    const sq = edtSquared(feature, w, h);
    for (let i = 0; i < sq.length; i++) sq[i] = Math.sqrt(sq[i]);
    return sq;
}

/**
 * Signed distance field: positive inside ink (distance to the nearest paper
 * pixel), negative outside (minus distance to the nearest ink pixel).
 *
 * This is the field Stage 5 re-weights from; `s >= -(W-1)/2` dilates thin ink
 * to a uniform W-pixel stroke with round joins.
 *
 * @param {Uint8Array|Uint8ClampedArray} ink non-zero = ink
 * @param {number} w
 * @param {number} h
 * @returns {Float32Array}
 */
export function signedDistance(ink, w, h) {
    const n = w * h;
    const paper = new Uint8Array(n);
    for (let i = 0; i < n; i++) paper[i] = ink[i] ? 0 : 1;

    const toInk = edt(ink, w, h);
    const toPaper = edt(paper, w, h);

    const s = new Float32Array(n);
    for (let i = 0; i < n; i++) s[i] = ink[i] ? toPaper[i] : -toInk[i];
    return s;
}
