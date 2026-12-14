/**
 * Stage 5 — print rasterisation (SPEC §3.5).
 *
 *   layout -> upsample -> ink-coverage threshold -> stroke reweight -> cleanup
 *
 * The two decisions that shape this file:
 *
 * 1. Density is an *ink-coverage target*, not a fixed threshold. A fixed
 *    threshold on the line extractor's output yields wildly different line
 *    density per image, because that output's brightness tracks source
 *    contrast. Coverage gives the same visual density across images, and is
 *    invariant to any monotone rescaling of the map.
 *
 * 2. Coverage is measured over the *fitted image rect only*. The white margins
 *    must not dilute the target, or a small drawing on a large page would come
 *    out systematically denser than a full-bleed one.
 *
 * DOM-free.
 */
import { PRINT } from './constants.js';
import { edt } from './edt.js';
import { labelComponents } from './unionfind.js';

/**
 * Page and placement geometry.
 *
 * @returns {{paper: string, orientation: 'portrait'|'landscape', pageW: number,
 *            pageH: number, marginPx: number, rect: {x:number,y:number,w:number,h:number}}}
 */
export function computeLayout({
    srcW,
    srcH,
    paper = 'letter',
    orientation = 'auto',
    marginPx = PRINT.safeMarginPx,
}) {
    const spec = PRINT.paper[paper];
    if (!spec) throw new RangeError(`unknown paper '${paper}'; expected ${Object.keys(PRINT.paper).join(', ')}`);
    if (!(Number.isFinite(srcW) && Number.isFinite(srcH)) || srcW <= 0 || srcH <= 0) {
        throw new RangeError(`source must be positive, got ${srcW}x${srcH}`);
    }

    // Orientation follows the source aspect unless overridden (SPEC §3.5.1):
    // a landscape car photo should not be letterboxed into a portrait sheet.
    const chosen = orientation === 'auto' ? (srcH >= srcW ? 'portrait' : 'landscape') : orientation;
    if (chosen !== 'portrait' && chosen !== 'landscape') {
        throw new RangeError(`orientation must be auto, portrait or landscape, got '${chosen}'`);
    }

    const pageW = chosen === 'portrait' ? spec.w : spec.h;
    const pageH = chosen === 'portrait' ? spec.h : spec.w;

    const safeW = pageW - 2 * marginPx;
    const safeH = pageH - 2 * marginPx;
    if (safeW <= 0 || safeH <= 0) {
        throw new RangeError(`margin ${marginPx} leaves no printable area on ${paper}`);
    }

    const scale = Math.min(safeW / srcW, safeH / srcH);
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));

    return {
        paper,
        orientation: chosen,
        pageW,
        pageH,
        marginPx,
        // Centred within the safe area, which is symmetric, so this is also
        // centred on the page.
        rect: { x: Math.round((pageW - w) / 2), y: Math.round((pageH - h) / 2), w, h },
    };
}

/**
 * Bilinear-blit `src` into `dst` at `rect`. Reads are clamped at the edges so a
 * one-pixel border does not darken under repeat-of-edge sampling.
 *
 * @param {Float32Array|Uint8Array} src length sw*sh, 255 = paper / 0 = ink
 */
export function blitUpscaled(src, sw, sh, dst, dstW, rect) {
    const sxScale = sw / rect.w;
    const syScale = sh / rect.h;

    for (let y = 0; y < rect.h; y++) {
        let fy = (y + 0.5) * syScale - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > sh - 1) fy = sh - 1;
        const y0 = Math.floor(fy);
        const y1 = Math.min(y0 + 1, sh - 1);
        const wy = fy - y0;
        const rowA = y0 * sw;
        const rowB = y1 * sw;
        const outRow = (rect.y + y) * dstW + rect.x;

        for (let x = 0; x < rect.w; x++) {
            let fx = (x + 0.5) * sxScale - 0.5;
            if (fx < 0) fx = 0;
            else if (fx > sw - 1) fx = sw - 1;
            const x0 = Math.floor(fx);
            const x1 = Math.min(x0 + 1, sw - 1);
            const wx = fx - x0;

            const a = src[rowA + x0];
            const b = src[rowA + x1];
            const c = src[rowB + x0];
            const d = src[rowB + x1];

            const top = a + (b - a) * wx;
            const bot = c + (d - c) * wx;
            const v = top + (bot - top) * wy;

            dst[outRow + x] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
        }
    }
    return dst;
}

/** 256-bin histogram over `rect`. Uint32 is enough: a page is 8.4 M pixels. */
export function buildHistogram(linePage, pageW, rect) {
    const hist = new Uint32Array(256);
    for (let y = 0; y < rect.h; y++) {
        const row = (rect.y + y) * pageW + rect.x;
        for (let x = 0; x < rect.w; x++) hist[linePage[row + x]]++;
    }
    return hist;
}

/**
 * Smallest threshold `T` whose ink fraction (`values < T`) reaches `target`,
 * walking upward from 0 because 0 is ink in the canonical format.
 *
 * Returns 256 when the target cannot be reached without counting pure-white
 * pixels as ink — the caller must treat that as "unreachable", not as a licence
 * to paint the page black.
 */
export function chooseInkThreshold(hist, total, target) {
    if (!(total > 0)) throw new RangeError(`total pixels must be positive, got ${total}`);
    const need = target * total;
    if (need <= 0) return 0;

    let acc = 0;
    for (let t = 0; t < 256; t++) {
        if (acc >= need) return t;
        acc += hist[t];
    }
    return 256;
}

/**
 * Binarise by ink coverage. Everything outside `rect` stays paper.
 *
 * @returns {{binarized: Uint8Array, threshold: number, coverage: number,
 *            unreachable: boolean, inkPixels: number}}
 */
export function thresholdByCoverage(linePage, pageW, rect, target) {
    const total = rect.w * rect.h;
    const hist = buildHistogram(linePage, pageW, rect);
    const raw = chooseInkThreshold(hist, total, target);

    // Clamping rather than painting the page black: a target the map cannot
    // support means the line extractor produced almost nothing, and the least
    // destructive response is to keep only the non-white pixels.
    const unreachable = raw === 256;
    const cutoff = unreachable ? 255 : raw;

    const binarized = new Uint8Array(linePage.length).fill(255);
    let inkPixels = 0;

    for (let y = 0; y < rect.h; y++) {
        const row = (rect.y + y) * pageW + rect.x;
        for (let x = 0; x < rect.w; x++) {
            const i = row + x;
            if (linePage[i] < cutoff) {
                binarized[i] = 0;
                inkPixels++;
            }
        }
    }

    // The most ink this map could ever yield: everything that is not pure
    // paper. When the target exceeds it there is no threshold that reaches it.
    const maxCoverage = (total - hist[255]) / total;

    return {
        binarized,
        threshold: cutoff,
        coverage: inkPixels / total,
        unreachable,
        inkPixels,
        maxCoverage,
    };
}

/**
 * Uniform stroke weighting via the distance transform (SPEC §3.5.3).
 *
 * Rather than building a signed field, this uses the algebraic reduction:
 * a pixel is kept when its distance to the nearest ink pixel is within
 * `(W-1)/2`, which dilates thin ink to exactly W with round joins and keeps
 * every ink pixel. That needs **one** EDT instead of two, halving the peak
 * buffer. The second transform is only computed when `hollowThick` asks for
 * solid regions to be capped into outlines.
 */
export function reweight(binarized, w, h, options = {}) {
    const { lineWidth = PRINT.lineWidthPx, hollowThick = PRINT.hollowThick } = options;
    if (!(lineWidth >= 1)) throw new RangeError(`lineWidth must be >= 1, got ${lineWidth}`);

    const n = w * h;
    const out = new Uint8Array(n).fill(255);

    const ink = new Uint8Array(n);
    let anyInk = false;
    for (let i = 0; i < n; i++) {
        if (binarized[i] === 0) {
            ink[i] = 1;
            anyInk = true;
        }
    }
    if (!anyInk) return out;

    const radius = (lineWidth - 1) / 2;
    const toInk = edt(ink, w, h);

    if (!hollowThick) {
        for (let i = 0; i < n; i++) {
            if (toInk[i] <= radius) out[i] = 0;
        }
        return out;
    }

    const paper = new Uint8Array(n);
    for (let i = 0; i < n; i++) paper[i] = ink[i] ? 0 : 1;
    const toPaper = edt(paper, w, h);
    const cap = lineWidth / 2;

    for (let i = 0; i < n; i++) {
        if (ink[i]) {
            if (toPaper[i] <= cap) out[i] = 0;
        } else if (toInk[i] <= radius) {
            out[i] = 0;
        }
    }
    return out;
}

/**
 * Connected-component cleanup (SPEC §3.5.4).
 *
 * Paper uses 4-connectivity and ink 8-connectivity, deliberately: holes leak
 * diagonally so they should be filled generously, while specks touch diagonally
 * so they should be removed generously.
 *
 * @returns {{out: Uint8Array, filled: number, removed: number}}
 */
export function cleanup(binary, w, h, options = {}) {
    const {
        pinholeAreaPx = PRINT.pinholeAreaPx,
        speckAreaPx = PRINT.lineWidthPx * PRINT.lineWidthPx,
    } = options;

    const n = w * h;
    const out = new Uint8Array(binary);
    let filled = 0;
    let removed = 0;

    // -- pinholes: small paper regions, 4-connected.
    // `out` already encodes paper as 255 (truthy) and ink as 0 (falsy), so it
    // doubles as the foreground mask without an extra allocation.
    {
        const { labels, sizes, count } = labelComponents(out, w, h, false);
        for (let l = 1; l <= count; l++) {
            if (sizes[l] < pinholeAreaPx) {
                filled += sizes[l];
            }
        }
        if (filled > 0) {
            for (let i = 0; i < n; i++) {
                const l = labels[i];
                if (l && sizes[l] < pinholeAreaPx) out[i] = 0;
            }
        }
    }

    // -- specks: small ink regions, 8-connected. Needs an inverted mask because
    // ink is 0, which is falsy.
    if (speckAreaPx > 0) {
        const ink = new Uint8Array(n);
        for (let i = 0; i < n; i++) ink[i] = out[i] === 0 ? 1 : 0;

        const { labels, sizes, count } = labelComponents(ink, w, h, true);
        for (let l = 1; l <= count; l++) {
            if (sizes[l] < speckAreaPx) removed += sizes[l];
        }
        if (removed > 0) {
            for (let i = 0; i < n; i++) {
                const l = labels[i];
                if (l && sizes[l] < speckAreaPx) out[i] = 255;
            }
        }
    }

    return { out, filled, removed };
}

/**
 * Full Stage 5. Keeps no state; the Worker retains `binarized` so a thickness
 * change can re-run reweight + cleanup without re-thresholding.
 *
 * @returns {{layout: object, binarized: Uint8Array,
 *            finalBinary: Uint8Array, threshold: number, coverage: number,
 *            unreachable: boolean, stats: object}}
 */
export function rasterizePrint({
    lineMap,
    srcW,
    srcH,
    paper = 'letter',
    orientation = 'auto',
    density = PRINT.inkTarget.flat,
    thickness = PRINT.lineWidthPx,
    hollowThick = PRINT.hollowThick,
    marginPx = PRINT.safeMarginPx,
    logger,
}) {
    if (!lineMap || typeof lineMap.length !== 'number') {
        throw new TypeError('rasterizePrint requires a lineMap typed array');
    }
    if (lineMap.length !== srcW * srcH) {
        throw new RangeError(`lineMap length ${lineMap.length} does not match ${srcW}x${srcH}`);
    }

    const layout = computeLayout({ srcW, srcH, paper, orientation, marginPx });
    const pagePixels = layout.pageW * layout.pageH;

    const stop = logger?.timer?.('stage', 'stage5');

    let t = logger?.timer?.('stage', 'stage5.threshold');
    const linePage = new Uint8Array(pagePixels).fill(255);
    blitUpscaled(lineMap, srcW, srcH, linePage, layout.pageW, layout.rect);
    const thresholds = thresholdByCoverage(linePage, layout.pageW, layout.rect, density);
    t?.({
        threshold: thresholds.threshold,
        coverage: Number(thresholds.coverage.toFixed(4)),
        unreachable: thresholds.unreachable,
    });

    if (thresholds.unreachable) {
        logger?.warn?.(
            'stage',
            `ink target ${(density * 100).toFixed(1)}% unreachable: this line map is at most ` +
                `${(thresholds.maxCoverage * 100).toFixed(1)}% non-paper, so the page will be ` +
                `sparser than requested (${(thresholds.coverage * 100).toFixed(1)}%).`
        );
    }

    t = logger?.timer?.('stage', 'stage5.reweight');
    const reweighted = reweight(thresholds.binarized, layout.pageW, layout.pageH, {
        lineWidth: thickness,
        hollowThick,
    });
    t?.({ lineWidth: thickness, hollowThick });

    t = logger?.timer?.('stage', 'stage5.cleanup');
    const cleaned = cleanup(reweighted, layout.pageW, layout.pageH, {
        speckAreaPx: thickness * thickness,
    });
    t?.({ filled: cleaned.filled, removed: cleaned.removed });

    const stats = {
        page: `${layout.pageW}x${layout.pageH}`,
        paper: layout.paper,
        orientation: layout.orientation,
        fitted: `${layout.rect.w}x${layout.rect.h}`,
        thickness,
        hollowThick,
        filled: cleaned.filled,
        removed: cleaned.removed,
    };
    stop?.(stats);

    return {
        layout,
        // linePage is deliberately not retained: 8.4 MB of a rounded, already
        // thresholded field, and nothing downstream needs it. On a phone that
        // is worth not holding.
        binarized: thresholds.binarized,
        finalBinary: cleaned.out,
        threshold: thresholds.threshold,
        coverage: thresholds.coverage,
        unreachable: thresholds.unreachable,
        stats,
    };
}
