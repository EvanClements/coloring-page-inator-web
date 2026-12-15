/**
 * Stage 3 — photo line map (SPEC §3.3).
 *
 *   segment (ORMBg) -> mask guard -> matte refine -> composite on white
 *                   -> line extraction (Informative Drawings) -> normalise
 *
 * Every numeric mismatch here is silent — a wrong preprocessing scale or a
 * flipped polarity still yields a plausible-looking picture — so the choices
 * are written down as functions with tests rather than inlined at a call site.
 *
 * Two traps this file exists to avoid:
 *
 * - **Preprocessing is per model.** ORMBg is `x/255` with no mean/std; IS-Net
 *   is `(x-128)/256`. The registry row carries which, and it is never assumed.
 * - **Polarity is not guaranteed.** The extractor's output can arrive dark-on-
 *   light or light-on-dark depending on the model revision. The border ring is
 *   compared against the interior and the field is inverted if the border is
 *   the darker of the two; canonical form is 255 = paper, 0 = ink.
 *
 * DOM-free. ORT and sessions are injected.
 */
import { PHOTO } from './constants.js';

// ---------------------------------------------------------------- geometry

/** Round up to the model's required dimension multiple. */
export function roundUpToMultiple(value, multiple = PHOTO.dimMultiple) {
    return Math.ceil(value / multiple) * multiple;
}

/**
 * Target dimensions for the line extractor: long edge at most `edge`, aspect
 * preserved exactly. Never upscales.
 *
 * These are the *content* dimensions. The model needs multiples of 32, and the
 * remainder is handled by padding with white (see `paddedDims`) rather than by
 * stretching — rounding 675 up to 704 distorted the print by 4.3%.
 */
export function fitLineDims(w, h, edge = PHOTO.lineEdge) {
    const long = Math.max(w, h);
    const scale = long <= edge ? 1 : edge / long;
    return {
        w: Math.max(1, Math.round(w * scale)),
        h: Math.max(1, Math.round(h * scale)),
    };
}

/** Dimensions to actually hand the model: content rounded up to the multiple. */
export function paddedDims(w, h, multiple = PHOTO.dimMultiple) {
    return {
        w: roundUpToMultiple(w, multiple),
        h: roundUpToMultiple(h, multiple),
    };
}

// ------------------------------------------------------------ resampling

/**
 * Bilinear resample of RGBA into CHW float32, applying the model's
 * preprocessing.
 *
 * @param {'unit'|'isnet'} preprocess
 * @returns {Float32Array} length 3*dw*dh, channel-major
 */
export function resampleToCHW(rgba, sw, sh, dw, dh, preprocess = 'unit', padW = dw, padH = dh) {
    const n = padW * padH;
    const out = new Float32Array(n * 3);
    const toScale = preprocess === 'isnet' ? (v) => (v - 128) / 256 : (v) => v / 255;
    const white = toScale(255);

    // Padding is white paper, not stretched content.
    if (padW !== dw || padH !== dh) {
        out.fill(white);
    }

    for (let y = 0; y < dh; y++) {
        let fy = ((y + 0.5) * sh) / dh - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > sh - 1) fy = sh - 1;
        const y0 = Math.floor(fy);
        const y1 = Math.min(y0 + 1, sh - 1);
        const wy = fy - y0;

        for (let x = 0; x < dw; x++) {
            let fx = ((x + 0.5) * sw) / dw - 0.5;
            if (fx < 0) fx = 0;
            else if (fx > sw - 1) fx = sw - 1;
            const x0 = Math.floor(fx);
            const x1 = Math.min(x0 + 1, sw - 1);
            const wx = fx - x0;

            const i00 = (y0 * sw + x0) * 4;
            const i10 = (y0 * sw + x1) * 4;
            const i01 = (y1 * sw + x0) * 4;
            const i11 = (y1 * sw + x1) * 4;

            const idx = y * padW + x;
            for (let c = 0; c < 3; c++) {
                const top = rgba[i00 + c] * (1 - wx) + rgba[i10 + c] * wx;
                const bot = rgba[i01 + c] * (1 - wx) + rgba[i11 + c] * wx;
                out[c * n + idx] = toScale(top * (1 - wy) + bot * wy);
            }
        }
    }
    return out;
}

/** Bilinear resample of a single-channel field. */
export function resampleField(src, sw, sh, dw, dh) {
    const out = new Float32Array(dw * dh);
    for (let y = 0; y < dh; y++) {
        let fy = ((y + 0.5) * sh) / dh - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > sh - 1) fy = sh - 1;
        const y0 = Math.floor(fy);
        const y1 = Math.min(y0 + 1, sh - 1);
        const wy = fy - y0;

        for (let x = 0; x < dw; x++) {
            let fx = ((x + 0.5) * sw) / dw - 0.5;
            if (fx < 0) fx = 0;
            else if (fx > sw - 1) fx = sw - 1;
            const x0 = Math.floor(fx);
            const x1 = Math.min(x0 + 1, sw - 1);
            const wx = fx - x0;

            const a = src[y0 * sw + x0];
            const b = src[y0 * sw + x1];
            const c = src[y1 * sw + x0];
            const d = src[y1 * sw + x1];
            out[y * dw + x] = (a * (1 - wx) + b * wx) * (1 - wy) + (c * (1 - wx) + d * wx) * wy;
        }
    }
    return out;
}

// ------------------------------------------------------- activation / guard

function sigmoid(v) {
    return 1 / (1 + Math.exp(-v));
}

/**
 * Force a model output into [0,1].
 *
 * A convolved model that already ends in Sigmoid lands in range and is only
 * clamped. A model exported with raw logits lands outside it, and a sigmoid is
 * applied instead — verified per run rather than assumed from the export.
 *
 * @returns {{data: Float32Array, appliedSigmoid: boolean}}
 */
export function activate(field) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < field.length; i++) {
        const v = field[i];
        if (!Number.isFinite(v)) continue;
        if (v < min) min = v;
        if (v > max) max = v;
    }

    const appliedSigmoid = min < 0 || max > 1;
    const out = new Float32Array(field.length);

    if (appliedSigmoid) {
        for (let i = 0; i < field.length; i++) {
            const v = field[i];
            out[i] = Number.isFinite(v) ? sigmoid(v) : 0;
        }
    } else {
        for (let i = 0; i < field.length; i++) {
            const v = field[i];
            out[i] = !Number.isFinite(v) ? 0 : v < 0 ? 0 : v > 1 ? 1 : v;
        }
    }
    return { data: out, appliedSigmoid };
}

export const GUARD_REASONS = Object.freeze({
    NON_FINITE: 'non-finite',
    ALL_FOREGROUND: 'all-foreground',
    ALL_BACKGROUND: 'all-background',
});

/**
 * Decide whether a matte is usable. An all-foreground or all-background mask
 * means segmentation failed in a way that would otherwise erase the whole
 * picture or leave the background untouched; both fall back to "no mask", which
 * still yields a usable line drawing of the full frame (SPEC §3.3.1).
 */
export function maskGuard(mask) {
    let min = Infinity;
    let max = -Infinity;
    let finite = true;

    for (let i = 0; i < mask.length; i++) {
        const v = mask[i];
        if (!Number.isFinite(v)) {
            finite = false;
            break;
        }
        if (v < min) min = v;
        if (v > max) max = v;
    }

    if (!finite) return { usable: false, reason: GUARD_REASONS.NON_FINITE, min, max };
    if (min > 0.98) return { usable: false, reason: GUARD_REASONS.ALL_FOREGROUND, min, max };
    if (max < 0.02) return { usable: false, reason: GUARD_REASONS.ALL_BACKGROUND, min, max };
    return { usable: true, reason: null, min, max };
}

// -------------------------------------------------------------- compositing

/**
 * Composite the photograph onto white through a matte.
 *
 * `out = mask * photo + (1 - mask) * 255`, per channel. The matte is resampled
 * to the photograph's resolution; a matte is a smooth alpha field, so
 * upscaling it is benign where upscaling pixels would not be.
 */
export function compositeOnWhite(rgba, w, h, mask, mw, mh) {
    const scaled = mw === w && mh === h ? mask : resampleField(mask, mw, mh, w, h);
    const out = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
        const m = scaled[i];
        const o = i * 4;
        out[o] = rgba[o] * m + 255 * (1 - m);
        out[o + 1] = rgba[o + 1] * m + 255 * (1 - m);
        out[o + 2] = rgba[o + 2] * m + 255 * (1 - m);
        out[o + 3] = 255;
    }
    return out;
}

// ---------------------------------------------------------------- polarity

/**
 * True when the field is light-on-dark and needs inverting to canonical
 * (255 = paper, 0 = ink).
 *
 * Compares the mean of the border ring against the overall mean: the margin of
 * a line drawing must be paper, so if the border is the darker of the two the
 * polarity is inverted.
 */
export function polarityInverted(field, w, h) {
    let total = 0;
    let border = 0;
    let borderCount = 0;

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const v = field[y * w + x];
            total += v;
            if (x === 0 || y === 0 || x === w - 1 || y === h - 1) {
                border += v;
                borderCount++;
            }
        }
    }

    const overallMean = total / (w * h);
    const borderMean = borderCount ? border / borderCount : overallMean;
    return borderMean < overallMean;
}

// ------------------------------------------------------------ model runners

/**
 * Run the segmenter.
 *
 * @param {object} ort the ORT module (for `Tensor`)
 * @param {object} session an InferenceSession for the segmenter
 * @param {object} row registry row (`inputEdge`, `preprocess`)
 * @returns {Promise<{mask: Float32Array|null, edge: number, guard: object, appliedSigmoid: boolean}>}
 */
export async function runSegmentation(ort, session, rgba, w, h, row) {
    const edge = row.inputEdge;
    const data = resampleToCHW(rgba, w, h, edge, edge, row.preprocess);
    const tensor = new ort.Tensor('float32', data, [1, 3, edge, edge]);

    const results = await session.run({ [session.inputNames[0]]: tensor });
    const out = results[session.outputNames[0]];

    const activated = activate(new Float32Array(out.data));
    const guard = maskGuard(activated.data);

    return {
        // A guarded-out mask becomes null: "skip masking and continue".
        mask: guard.usable ? activated.data : null,
        edge,
        guard,
        appliedSigmoid: activated.appliedSigmoid,
    };
}

/**
 * Run the line extractor on the (optionally masked) photograph.
 *
 * @returns {Promise<{data: Float32Array, w: number, h: number,
 *                    inverted: boolean, appliedSigmoid: boolean}>}
 *   `data` is canonical 255 = paper, 0 = ink.
 */
export async function runLineExtraction(ort, session, rgba, w, h, mask, maskEdge) {
    const source = mask ? compositeOnWhite(rgba, w, h, mask, maskEdge, maskEdge) : rgba;
    const { w: dw, h: dh } = fitLineDims(w, h);
    const { w: pw, h: ph } = paddedDims(dw, dh);

    const data = resampleToCHW(source, w, h, dw, dh, 'unit', pw, ph);
    const tensor = new ort.Tensor('float32', data, [1, 3, ph, pw]);

    const results = await session.run({ [session.inputNames[0]]: tensor });
    const out = results[session.outputNames[0]];

    const activated = activate(new Float32Array(out.data));

    // Crop the white padding away again: the content is dw x dh, and that exact
    // aspect is what Stage 5 fits to the page.
    const field = new Float32Array(dw * dh);
    for (let y = 0; y < dh; y++) {
        for (let x = 0; x < dw; x++) field[y * dw + x] = activated.data[y * pw + x];
    }

    const inverted = polarityInverted(field, dw, dh);
    const lineMap = new Float32Array(field.length);
    for (let i = 0; i < field.length; i++) {
        // Fixed x255. No per-image min-max or contrast stretch: the Stage 5
        // coverage threshold is invariant to monotone rescale anyway.
        const v = inverted ? 1 - field[i] : field[i];
        lineMap[i] = v * 255;
    }

    return { data: lineMap, w: dw, h: dh, inverted, appliedSigmoid: activated.appliedSigmoid };
}
