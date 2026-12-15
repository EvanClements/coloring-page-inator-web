/**
 * Stage 4 — flat line map (SPEC §3.4).
 *
 * For logos, clipart and flat graphics: quantise colour, then draw the
 * boundaries between colour regions. No model, so this route works on every
 * device and downloads nothing — it is the reason the app is usable at all
 * before the segmenter is fetched.
 *
 * Pipeline:
 *   OKLab -> K-means++ (adaptive K) -> 3x3 mode filter
 *         -> fringe removal (morphological open) -> small-region merge
 *         -> boundary extraction -> gaussian blur
 *
 * Two steps do the real work and are easy to underestimate:
 *
 * - **Fringe removal.** Anti-aliased edges between two flat colours are a
 *   smooth ramp of blend colours. K-means dutifully gives those blends their
 *   own thin clusters, and the boundaries of those clusters become a spurious
 *   double line tracing every edge. A morphological open kills regions too thin
 *   to be real, and each surviving pixel adopts the label of the nearest one
 *   that survived.
 *
 * - **Mode filter before fringe removal.** Ordered that way so isolated
 *   single-pixel mislabels are gone before they can seed a spurious region.
 *
 * DOM-free.
 */
import { FLAT } from './constants.js';
import { rgbaToOklabPlanes, deltaE } from './colour.js';
import { labelComponents } from './unionfind.js';

/** Deterministic PRNG (mulberry32). K-means++ must be reproducible. */
export function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function nearest(samples, s, centres, k) {
    const l = samples.L[s];
    const a = samples.a[s];
    const b = samples.b[s];
    let best = 0;
    let bestD = Infinity;
    for (let c = 0; c < k; c++) {
        const dl = l - centres[c * 3];
        const da = a - centres[c * 3 + 1];
        const db = b - centres[c * 3 + 2];
        const d = dl * dl + da * da + db * db;
        if (d < bestD) {
            bestD = d;
            best = c;
        }
    }
    return { index: best, distance: bestD };
}

/**
 * K-means++ on a strided subsample, then up to `passes` refinement passes over
 * the full image, then merge clusters closer than `mergeDeltaE`.
 *
 * @returns {{labels: Uint8Array, centres: Float32Array, k: number}}
 */
export function kmeansFlat(planes, w, h, options = {}) {
    const {
        k0 = FLAT.k0,
        kMin = FLAT.kMin,
        subsample = FLAT.subsample,
        passes = FLAT.passes,
        mergeDeltaE = FLAT.deltaE,
        seed = FLAT.seed,
        maxIterations = 20,
    } = options;

    const n = w * h;
    const stride = Math.max(1, Math.round(1 / subsample));
    const sampleCount = Math.ceil(n / stride);

    const samples = {
        L: new Float32Array(sampleCount),
        a: new Float32Array(sampleCount),
        b: new Float32Array(sampleCount),
    };
    for (let s = 0, i = 0; i < n; i += stride, s++) {
        samples.L[s] = planes.L[i];
        samples.a[s] = planes.a[i];
        samples.b[s] = planes.b[i];
    }

    const rand = mulberry32(seed);
    const kInit = Math.min(k0, sampleCount);
    const centres = new Float32Array(k0 * 3);
    const counts = new Int32Array(k0);

    // --- K-means++ seeding on the subsample.
    let first = Math.floor(rand() * sampleCount);
    centres[0] = samples.L[first];
    centres[1] = samples.a[first];
    centres[2] = samples.b[first];

    const minDist = new Float32Array(sampleCount).fill(Infinity);
    for (let c = 1; c < kInit; c++) {
        let total = 0;
        for (let s = 0; s < sampleCount; s++) {
            const dl = samples.L[s] - centres[(c - 1) * 3];
            const da = samples.a[s] - centres[(c - 1) * 3 + 1];
            const db = samples.b[s] - centres[(c - 1) * 3 + 2];
            const d = dl * dl + da * da + db * db;
            if (d < minDist[s]) minDist[s] = d;
            total += minDist[s];
        }
        let pick = 0;
        if (total > 0) {
            let target = rand() * total;
            for (let s = 0; s < sampleCount; s++) {
                target -= minDist[s];
                if (target <= 0) {
                    pick = s;
                    break;
                }
            }
        }
        centres[c * 3] = samples.L[pick];
        centres[c * 3 + 1] = samples.a[pick];
        centres[c * 3 + 2] = samples.b[pick];
    }

    // --- Lloyd iterations on the subsample.
    const sampleLabels = new Uint8Array(sampleCount);
    for (let iter = 0; iter < maxIterations; iter++) {
        let changed = 0;
        for (let s = 0; s < sampleCount; s++) {
            const { index } = nearest(samples, s, centres, kInit);
            if (sampleLabels[s] !== index) {
                sampleLabels[s] = index;
                changed++;
            }
        }

        const sums = new Float64Array(k0 * 3);
        counts.fill(0);
        for (let s = 0; s < sampleCount; s++) {
            const c = sampleLabels[s];
            counts[c]++;
            sums[c * 3] += samples.L[s];
            sums[c * 3 + 1] += samples.a[s];
            sums[c * 3 + 2] += samples.b[s];
        }
        for (let c = 0; c < kInit; c++) {
            if (counts[c] === 0) continue;
            centres[c * 3] = sums[c * 3] / counts[c];
            centres[c * 3 + 1] = sums[c * 3 + 1] / counts[c];
            centres[c * 3 + 2] = sums[c * 3 + 2] / counts[c];
        }
        if (changed === 0) break;
    }

    // --- Full-resolution refinement passes, early exit on convergence.
    let labels = new Uint8Array(n);
    for (let pass = 0; pass < passes; pass++) {
        let changed = 0;
        const sums = new Float64Array(k0 * 3);
        const fullCounts = new Int32Array(k0);

        for (let i = 0; i < n; i++) {
            const dl = planes.L[i];
            const da = planes.a[i];
            const db = planes.b[i];
            let best = 0;
            let bestD = Infinity;
            for (let c = 0; c < kInit; c++) {
                const x = dl - centres[c * 3];
                const y = da - centres[c * 3 + 1];
                const z = db - centres[c * 3 + 2];
                const d = x * x + y * y + z * z;
                if (d < bestD) {
                    bestD = d;
                    best = c;
                }
            }
            if (labels[i] !== best) {
                labels[i] = best;
                changed++;
            }
            fullCounts[best]++;
            sums[best * 3] += dl;
            sums[best * 3 + 1] += da;
            sums[best * 3 + 2] += db;
        }

        for (let c = 0; c < kInit; c++) {
            if (fullCounts[c] === 0) continue;
            centres[c * 3] = sums[c * 3] / fullCounts[c];
            centres[c * 3 + 1] = sums[c * 3 + 1] / fullCounts[c];
            centres[c * 3 + 2] = sums[c * 3 + 2] / fullCounts[c];
        }
        if (changed === 0) break;
    }

    // --- Merge clusters closer than the ΔE threshold, down to kMin.
    let k = kInit;
    let labelCounts = new Int32Array(k0);
    for (let p = 0; p < n; p++) labelCounts[labels[p]]++;

    for (;;) {
        if (k <= kMin) break;

        let bi = -1;
        let bj = -1;
        let bestD = mergeDeltaE;
        for (let i = 0; i < k; i++) {
            for (let j = i + 1; j < k; j++) {
                const d = deltaE(
                    centres[i * 3],
                    centres[i * 3 + 1],
                    centres[i * 3 + 2],
                    centres[j * 3],
                    centres[j * 3 + 1],
                    centres[j * 3 + 2]
                );
                if (d < bestD) {
                    bestD = d;
                    bi = i;
                    bj = j;
                }
            }
        }
        if (bi < 0) break;

        // Merge bj into bi, weighted by how many pixels each actually owns.
        const ci = labelCounts[bi];
        const cj = labelCounts[bj];
        const total = ci + cj || 1;
        for (let ch = 0; ch < 3; ch++) {
            centres[bi * 3 + ch] = (centres[bi * 3 + ch] * ci + centres[bj * 3 + ch] * cj) / total;
        }
        labelCounts[bi] = total;

        for (let p = 0; p < n; p++) {
            if (labels[p] === bj) labels[p] = bi;
        }

        // Compact: move the last cluster into bj's vacated slot.
        k--;
        if (bj !== k) {
            centres[bj * 3] = centres[k * 3];
            centres[bj * 3 + 1] = centres[k * 3 + 1];
            centres[bj * 3 + 2] = centres[k * 3 + 2];
            labelCounts[bj] = labelCounts[k];
            for (let p = 0; p < n; p++) {
                if (labels[p] === k) labels[p] = bj;
            }
        }
    }

    // --- Reassign against the final, reduced palette.
    if (k < kInit) {
        for (let i = 0; i < n; i++) {
            const l = planes.L[i];
            const a = planes.a[i];
            const b = planes.b[i];
            let best = 0;
            let bestD = Infinity;
            for (let c = 0; c < k; c++) {
                const x = l - centres[c * 3];
                const y = a - centres[c * 3 + 1];
                const z = b - centres[c * 3 + 2];
                const d = x * x + y * y + z * z;
                if (d < bestD) {
                    bestD = d;
                    best = c;
                }
            }
            labels[i] = best;
        }
    }

    return { labels, centres: centres.slice(0, k * 3), k };
}

/**
 * Bilinear upscale so the long edge reaches at least `minLongEdge`. Never
 * downscales, returns the input untouched when already large enough.
 *
 * Small sources are upscaled before quantising because the flat route's 3×3
 * morphology (open, mode filter) erases features only a few pixels wide; a
 * 480×675 jersey lost every stripe at native size.
 */
export function upscaleRGBA(rgba, w, h, minLongEdge) {
    const long = Math.max(w, h);
    if (long >= minLongEdge) return { rgba, w, h };

    const scale = minLongEdge / long;
    const nw = Math.max(1, Math.round(w * scale));
    const nh = Math.max(1, Math.round(h * scale));
    const out = new Uint8ClampedArray(nw * nh * 4);

    for (let y = 0; y < nh; y++) {
        let fy = ((y + 0.5) * h) / nh - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > h - 1) fy = h - 1;
        const y0 = Math.floor(fy);
        const y1 = Math.min(y0 + 1, h - 1);
        const wy = fy - y0;
        for (let x = 0; x < nw; x++) {
            let fx = ((x + 0.5) * w) / nw - 0.5;
            if (fx < 0) fx = 0;
            else if (fx > w - 1) fx = w - 1;
            const x0 = Math.floor(fx);
            const x1 = Math.min(x0 + 1, w - 1);
            const wx = fx - x0;
            const i00 = (y0 * w + x0) * 4;
            const i10 = (y0 * w + x1) * 4;
            const i01 = (y1 * w + x0) * 4;
            const i11 = (y1 * w + x1) * 4;
            const o = (y * nw + x) * 4;
            for (let c = 0; c < 4; c++) {
                const top = rgba[i00 + c] * (1 - wx) + rgba[i10 + c] * wx;
                const bot = rgba[i01 + c] * (1 - wx) + rgba[i11 + c] * wx;
                out[o + c] = top * (1 - wy) + bot * wy;
            }
        }
    }
    return { rgba: out, w: nw, h: nh };
}

/**
 * 3×3 mode filter. Tie-break: prefer the centre pixel's own label, else the
 * lowest index — both deterministic, so the same input always filters the same
 * way.
 */
export function modeFilter(labels, w, h, k) {
    const out = new Uint8Array(labels.length);
    const counts = new Uint16Array(k);

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            counts.fill(0);
            for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= h) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx;
                    if (nx < 0 || nx >= w) continue;
                    counts[labels[ny * w + nx]]++;
                }
            }
            const centreLabel = labels[y * w + x];
            let best = centreLabel;
            let bestCount = counts[centreLabel];
            for (let c = 0; c < k; c++) {
                if (counts[c] > bestCount) {
                    bestCount = counts[c];
                    best = c;
                }
            }
            out[y * w + x] = best;
        }
    }
    return out;
}

/**
 * Fringe removal: morphological open per label, then each non-surviving pixel
 * adopts the label of the nearest surviving one.
 *
 * No per-label mask is allocated. A pixel survives the open iff it is inside
 * the erosion of its own label AND some 3×3 neighbour of it is inside that
 * erosion — computed with two direct predicate passes.
 */
export function removeFringes(labels, w, h) {
    const n = w * h;
    const eroded = new Uint8Array(n);

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * w + x;
            const label = labels[i];
            let keep = 1;
            for (let dy = -1; dy <= 1 && keep; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= h) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx;
                    if (nx < 0 || nx >= w) continue;
                    if (labels[ny * w + nx] !== label) {
                        keep = 0;
                        break;
                    }
                }
            }
            eroded[i] = keep;
        }
    }

    const survived = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * w + x;
            const label = labels[i];
            let keep = 0;
            for (let dy = -1; dy <= 1 && !keep; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= h) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx;
                    if (nx < 0 || nx >= w) continue;
                    const j = ny * w + nx;
                    if (eroded[j] && labels[j] === label) {
                        keep = 1;
                        break;
                    }
                }
            }
            survived[i] = keep;
        }
    }

    return reassignToNearestSurviving(labels, survived, w, h);
}

/**
 * Multi-source BFS from surviving pixels. The queue is seeded in raster order
 * so the result does not depend on traversal timing.
 */
function reassignToNearestSurviving(labels, survived, w, h) {
    const n = w * h;
    const out = new Uint8Array(labels);
    const queue = new Int32Array(n);
    let head = 0;
    let tail = 0;

    for (let i = 0; i < n; i++) {
        if (survived[i]) queue[tail++] = i;
    }
    if (tail === 0) {
        // Everything was fringe: keep the original labels rather than return a
        // single-label sheet.
        return out;
    }

    while (head < tail) {
        const i = queue[head++];
        const y = (i / w) | 0;
        const x = i - y * w;
        const label = out[i];

        for (let d = 0; d < 4; d++) {
            const nx = x + (d === 0 ? -1 : d === 1 ? 1 : 0);
            const ny = y + (d === 2 ? -1 : d === 3 ? 1 : 0);
            if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
            const j = ny * w + nx;
            if (survived[j]) continue;
            out[j] = label;
            survived[j] = 1;
            queue[tail++] = j;
        }
    }
    return out;
}

/**
 * Merge connected regions smaller than `minRegionFrac` of the image into the
 * neighbouring label they touch most.
 */
export function mergeSmallRegions(labels, w, h, minRegionFrac = FLAT.minRegionFrac) {
    const n = w * h;
    const minArea = Math.max(1, Math.floor(minRegionFrac * n));
    const out = new Uint8Array(labels);
    const mask = new Uint8Array(n);

    // Which labels actually occur? Scanning all 256 possible values would be
    // ~800M operations at 2048x1536 for the privilege of testing 251 labels
    // that cannot be present (k0 is 8).
    const present = new Uint8Array(256);
    for (let i = 0; i < n; i++) present[out[i]] = 1;

    for (let label = 0; label < 256; label++) {
        if (!present[label]) continue;
        for (let i = 0; i < n; i++) mask[i] = out[i] === label ? 1 : 0;

        // `out` is checked below for neighbouring labels, so scan this label's
        // components separately.
        const { labels: comps, sizes, count } = labelComponents(mask, w, h, true);

        const votes = new Map();
        let anySmall = false;
        for (let c = 1; c <= count; c++) {
            if (sizes[c] < minArea) {
                anySmall = true;
                break;
            }
        }
        if (!anySmall) continue;

        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                const c = comps[i];
                if (!c || sizes[c] >= minArea) continue;

                let tally = votes.get(c);
                if (!tally) {
                    tally = new Map();
                    votes.set(c, tally);
                }
                for (let d = 0; d < 4; d++) {
                    const nx = x + (d === 0 ? -1 : d === 1 ? 1 : 0);
                    const ny = y + (d === 2 ? -1 : d === 3 ? 1 : 0);
                    if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
                    const other = out[ny * w + nx];
                    if (other === label) continue;
                    tally.set(other, (tally.get(other) ?? 0) + 1);
                }
            }
        }

        const replacement = new Map();
        for (const [c, tally] of votes) {
            let bestLabel = -1;
            let bestCount = -1;
            for (const [candidate, count2] of tally) {
                if (count2 > bestCount) {
                    bestCount = count2;
                    bestLabel = candidate;
                }
            }
            replacement.set(c, bestLabel);
        }

        for (let i = 0; i < n; i++) {
            const c = comps[i];
            if (!c || sizes[c] >= minArea) continue;
            // Compressed components would shrink during this pass, hence the
            // separate comps array.
            const next = replacement.get(c);
            if (next >= 0) out[i] = next;
        }
    }

    return out;
}

/** Gaussian blur over a Float32Array with edge clamping. */
export function blurField(src, w, h, sigma = 1) {
    const radius = Math.max(1, Math.ceil(sigma * 3));
    const kernel = new Float32Array(radius * 2 + 1);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
        const v = Math.exp(-(i * i) / (2 * sigma * sigma));
        kernel[i + radius] = v;
        sum += v;
    }
    for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let k = -radius; k <= radius; k++) {
                let nx = x + k;
                if (nx < 0) nx = 0;
                else if (nx >= w) nx = w - 1;
                acc += src[row + nx] * kernel[k + radius];
            }
            tmp[row + x] = acc;
        }
    }

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let k = -radius; k <= radius; k++) {
                let ny = y + k;
                if (ny < 0) ny = 0;
                else if (ny >= h) ny = h - 1;
                acc += tmp[ny * w + x] * kernel[k + radius];
            }
            out[y * w + x] = acc;
        }
    }

    return out;
}

/**
 * Full Stage 4.
 *
 * @param {Uint8ClampedArray|Uint8Array} rgba length w*h*4
 * @returns {{data: Float32Array, w: number, h: number, k: number,
 *            centres: Float32Array, stats: object}}
 *   `data` is canonical: 255 = paper, 0 = ink.
 */
export function buildFlatLineMap(rgba, w, h, options = {}) {
    const logger = options.logger;
    const stop = logger?.timer?.('stage', 'stage4');

    let t = logger?.timer?.('stage', 'stage4.quantise');
    const planes = rgbaToOklabPlanes(rgba, w, h);
    const { labels: rawLabels, centres, k } = kmeansFlat(planes, w, h, options);
    t?.({ k });

    t = logger?.timer?.('stage', 'stage4.mode');
    let labels = modeFilter(rawLabels, w, h, k);
    t?.();

    t = logger?.timer?.('stage', 'stage4.fringes');
    labels = removeFringes(labels, w, h);
    t?.();

    t = logger?.timer?.('stage', 'stage4.regions');
    labels = mergeSmallRegions(labels, w, h, options.minRegionFrac ?? FLAT.minRegionFrac);
    t?.();

    // Boundary: ink where a 4-neighbour carries a different label.
    t = logger?.timer?.('stage', 'stage4.boundaries');
    const field = new Float32Array(w * h).fill(255);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * w + x;
            const label = labels[i];
            let boundary = false;
            if (x > 0 && labels[i - 1] !== label) boundary = true;
            else if (x < w - 1 && labels[i + 1] !== label) boundary = true;
            else if (y > 0 && labels[i - w] !== label) boundary = true;
            else if (y < h - 1 && labels[i + w] !== label) boundary = true;
            if (boundary) field[i] = 0;
        }
    }

    // σ≈1 blur so upscaling to 300 dpi does not stair-step (SPEC §3.4).
    const data = blurField(field, w, h, 1);
    t?.();

    stop?.({ k, w, h });

    return { data, w, h, k, centres };
}
