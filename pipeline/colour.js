/**
 * Colour space helpers: sRGB -> linear -> OKLab, and perceptual distance.
 *
 * OKLab is used by the flat route because K-means over sRGB buckets colour
 * differences the way a camera sensor does, not the way an eye does — two
 * visually distinct logo colours can sit close together in sRGB, and two
 * near-identical ones far apart.
 *
 * Matrices are Björn Ottosson's reference values.
 * No DOM.
 */

/**
 * sRGB transfer function, evaluated once for all 256 8-bit codes.
 * Index by the raw byte: LINEAR_LUT[byte] in [0, 1].
 */
export const SRGB_TO_LINEAR = (() => {
    const lut = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
        const c = i / 255;
        lut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    return lut;
})();

function cbrt(x) {
    return x < 0 ? -Math.pow(-x, 1 / 3) : Math.pow(x, 1 / 3);
}

/**
 * Linear-light RGB (0..1) to OKLab.
 * Writes into `out` as [L, a, b] to avoid allocating in hot loops.
 * @param {Float32Array} out length >= 3
 */
export function linearToOklab(r, g, b, out) {
    const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
    const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
    const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

    const l_ = cbrt(l);
    const m_ = cbrt(m);
    const s_ = cbrt(s);

    out[0] = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
    out[1] = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
    out[2] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;
    return out;
}

/**
 * 8-bit sRGB to OKLab, allocating a fresh [L, a, b].
 * Convenience only — per-pixel code should use `linearToOklab` with a scratch.
 */
export function srgb8ToOklab(r8, g8, b8) {
    const out = new Float32Array(3);
    return linearToOklab(SRGB_TO_LINEAR[r8], SRGB_TO_LINEAR[g8], SRGB_TO_LINEAR[b8], out);
}

/**
 * Squared Euclidean distance in OKLab. Raw units, not scaled.
 */
export function oklabDistanceSq(l1, a1, b1, l2, a2, b2) {
    const dl = l1 - l2;
    const da = a1 - a2;
    const db = b1 - b2;
    return dl * dl + da * da + db * db;
}

/**
 * Scale factor that turns raw OKLab Euclidean distance into the "1 unit is
 * about one just-noticeable difference x 100" convention the spec quotes
 * thresholds in. `KMEANS_DELTA_E = 5` therefore means raw distance 0.05.
 */
export const DELTA_E_SCALE = 100;

/**
 * Scaled perceptual difference between two OKLab colours.
 * Symmetric; 0 for identical colours.
 */
export function deltaE(l1, a1, b1, l2, a2, b2) {
    return DELTA_E_SCALE * Math.sqrt(oklabDistanceSq(l1, a1, b1, l2, a2, b2));
}

/**
 * Split an RGBA buffer into three full-resolution OKLab planes.
 *
 * The flat route needs all three planes at once for the labelling pass, then
 * frees them — hence separate arrays rather than interleaved.
 *
 * @param {Uint8ClampedArray|Uint8Array} rgba length w*h*4
 * @returns {{L: Float32Array, a: Float32Array, b: Float32Array}}
 */
export function rgbaToOklabPlanes(rgba, w, h) {
    const n = w * h;
    const L = new Float32Array(n);
    const A = new Float32Array(n);
    const B = new Float32Array(n);
    const lab = new Float32Array(3);

    for (let i = 0; i < n; i++) {
        const o = i * 4;
        linearToOklab(
            SRGB_TO_LINEAR[rgba[o]],
            SRGB_TO_LINEAR[rgba[o + 1]],
            SRGB_TO_LINEAR[rgba[o + 2]],
            lab
        );
        L[i] = lab[0];
        A[i] = lab[1];
        B[i] = lab[2];
    }

    return { L, a: A, b: B };
}
