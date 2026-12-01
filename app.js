import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/+esm';

const TEED_FALLBACK = 512;   // fixed input size used if the model rejects the crop size
const ANALYSIS_MAX = 2048;   // long edge of alpha analysis copy (iOS canvas memory)
const LONG_EDGE = 1024;      // TEED input long edge (inference grid)
const OUTPUT_SCALE = 2;      // preview/export rasteriser scale vs inference grid
const BIREFNET_SIZE = 1024;  // BiRefNet input resolution

// <PURE>
// Pure helpers: typed arrays in, typed arrays out, no DOM.
// Grid convention: index = y * w + x.

// ---- colour / alpha helpers ----

function boxBlurRGBA(src, w, h, r) {
    const n = w * h;
    const out = new Uint8ClampedArray(src.length);
    if (r <= 0) { out.set(src); return out; }
    const planes = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) {
        planes[0][i] = src[i * 4];
        planes[1][i] = src[i * 4 + 1];
        planes[2][i] = src[i * 4 + 2];
    }
    const tmp = new Float32Array(n);
    for (let pass = 0; pass < 3; pass++) {
        for (let c = 0; c < 3; c++) {
            boxBlurLines(planes[c], tmp, w, h, r, true);
            boxBlurLines(tmp, planes[c], w, h, r, false);
        }
    }
    for (let i = 0; i < n; i++) {
        out[i * 4] = planes[0][i];
        out[i * 4 + 1] = planes[1][i];
        out[i * 4 + 2] = planes[2][i];
        out[i * 4 + 3] = src[i * 4 + 3];
    }
    return out;
}

function boxBlurLines(src, dst, w, h, r, horizontal) {
    const len = horizontal ? w : h;
    const lines = horizontal ? h : w;
    const stride = horizontal ? 1 : w;
    const inv = 1 / (2 * r + 1);
    for (let line = 0; line < lines; line++) {
        const base = horizontal ? line * w : line;
        let sum = 0;
        for (let j = -r; j <= r; j++) {
            const k = j < 0 ? 0 : (j > len - 1 ? len - 1 : j);
            sum += src[base + k * stride];
        }
        for (let i = 0; i < len; i++) {
            dst[base + i * stride] = sum * inv;
            const add = Math.min(i + r + 1, len - 1);
            const rem = Math.max(i - r, 0);
            sum += src[base + add * stride] - src[base + rem * stride];
        }
    }
}

// Gaussian blur for Float32Array maps (used for soft mask and ridge pre-smoothing)
function gaussianBlurF32(src, w, h, radius) {
    if (radius <= 0) return new Float32Array(src);
    const sigma = radius / 2.0;
    const k = Math.max(1, Math.ceil(radius * 2));
    const ksize = 2 * k + 1;
    const kernel = new Float32Array(ksize);
    let sum = 0;
    for (let i = 0; i < ksize; i++) {
        const d = i - k;
        kernel[i] = Math.exp(-(d * d) / (2 * sigma * sigma));
        sum += kernel[i];
    }
    for (let i = 0; i < ksize; i++) kernel[i] /= sum;

    const tmp = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let i = 0; i < ksize; i++) {
                const nx = Math.min(w - 1, Math.max(0, x + i - k));
                acc += src[y * w + nx] * kernel[i];
            }
            tmp[y * w + x] = acc;
        }
    }

    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let i = 0; i < ksize; i++) {
                const ny = Math.min(h - 1, Math.max(0, y + i - k));
                acc += tmp[ny * w + x] * kernel[i];
            }
            out[y * w + x] = acc;
        }
    }
    return out;
}

function rgbaToCHW(rgba, w, h) {
    const n = w * h;
    const out = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) {
        out[i] = rgba[i * 4];
        out[n + i] = rgba[i * 4 + 1];
        out[2 * n + i] = rgba[i * 4 + 2];
    }
    return out;
}

// Normalizes to ImageNet stats for BiRefNet
function rgbaToCHWNormalized(rgba, w, h) {
    const n = w * h;
    const out = new Float32Array(3 * n);
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];
    for (let i = 0; i < n; i++) {
        out[i] = (rgba[i * 4] / 255 - mean[0]) / std[0];
        out[n + i] = (rgba[i * 4 + 1] / 255 - mean[1]) / std[1];
        out[2 * n + i] = (rgba[i * 4 + 2] / 255 - mean[2]) / std[2];
    }
    return out;
}

function minMaxNormalize(data) {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < data.length; i++) {
        if (data[i] < min) min = data[i];
        if (data[i] > max) max = data[i];
    }
    const range = (max - min) || 1;
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = (data[i] - min) / range;
    return out;
}

function bilinearResample(src, sw, sh, dw, dh) {
    const out = new Float32Array(dw * dh);
    const sx = sw / dw, sy = sh / dh;
    for (let y = 0; y < dh; y++) {
        let fy = (y + 0.5) * sy - 0.5;
        if (fy < 0) fy = 0;
        if (fy > sh - 1) fy = sh - 1;
        const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, sh - 1), wy = fy - y0;
        for (let x = 0; x < dw; x++) {
            let fx = (x + 0.5) * sx - 0.5;
            if (fx < 0) fx = 0;
            if (fx > sw - 1) fx = sw - 1;
            const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, sw - 1), wx = fx - x0;
            const a = src[y0 * sw + x0], b = src[y0 * sw + x1];
            const c = src[y1 * sw + x0], d = src[y1 * sw + x1];
            out[y * dw + x] = (a * (1 - wx) + b * wx) * (1 - wy) + (c * (1 - wx) + d * wx) * wy;
        }
    }
    return out;
}

// ---- sizing & connected components ----

function inferenceSize(ow, oh, longEdge = LONG_EDGE) {
    const s = Math.min(1, longEdge / Math.max(ow, oh));
    return {
        W: Math.max(16, Math.round((ow * s) / 16) * 16),
        H: Math.max(16, Math.round((oh * s) / 16) * 16),
    };
}

function labelComponents(bin, w, h, eight) {
    const n = w * h;
    const labels = new Int32Array(n);
    const sizes = [0];
    const stack = new Int32Array(n);
    let count = 0;
    for (let s = 0; s < n; s++) {
        if (!bin[s] || labels[s]) continue;
        count++;
        let sp = 0, size = 0;
        labels[s] = count;
        stack[sp++] = s;
        while (sp > 0) {
            const p = stack[--sp];
            size++;
            const y = (p / w) | 0, x = p - y * w;
            for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= h) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    if (dx === 0 && dy === 0) continue;
                    if (!eight && dx !== 0 && dy !== 0) continue;
                    const nx = x + dx;
                    if (nx < 0 || nx >= w) continue;
                    const q = ny * w + nx;
                    if (bin[q] && !labels[q]) {
                        labels[q] = count;
                        stack[sp++] = q;
                    }
                }
            }
        }
        sizes.push(size);
    }
    return { labels, sizes: Int32Array.from(sizes), count };
}

// ---- soft mask stage ----

function buildSoftMask(alphaFull, w, h, useBG) {
    const n = w * h;
    if (!useBG || !alphaFull) {
        return new Float32Array(n).fill(1);
    }
    const radius = Math.max(4, Math.min(16, 0.015 * Math.max(w, h)));
    const floatAlpha = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const a = alphaFull[i] / 255;
        floatAlpha[i] = Math.min(1, Math.pow(a, 0.7));
    }
    return gaussianBlurF32(floatAlpha, w, h, radius);
}

// ---- edge map -> binary edge mask ----

function thresholdsFromDetail(detail) {
    const hi = 0.85 - 0.5 * (detail / 100);
    return { hi, lo: Math.max(0.02, hi * 0.5) };
}

function minAreaFromSlider(value, w, h) {
    return (value / 1000) * w * h;
}

function hysteresis(vals, w, h, lo, hi) {
    const n = w * h;
    const keep = new Uint8Array(n);
    const stack = new Int32Array(n);
    let sp = 0;
    for (let i = 0; i < n; i++) {
        if (vals[i] >= hi) { keep[i] = 1; stack[sp++] = i; }
    }
    while (sp > 0) {
        const p = stack[--sp];
        const y = (p / w) | 0, x = p - y * w;
        for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = x + dx;
                if (nx < 0 || nx >= w) continue;
                const q = ny * w + nx;
                if (!keep[q] && vals[q] >= lo) {
                    keep[q] = 1;
                    stack[sp++] = q;
                }
            }
        }
    }
    return keep;
}

function removeSpecks(edge, w, h, minArea) {
    const n = w * h;
    const { labels, sizes } = labelComponents(edge, w, h, true);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        const l = labels[i];
        if (l && sizes[l] >= minArea) out[i] = 1;
    }
    return out;
}

function computeEdgeMask({ edgeNorm, softMask, w, h, detail, specks, bgKeep }) {
    const n = w * h;
    const { hi, lo } = thresholdsFromDetail(detail);

    const smoothedEdges = gaussianBlurF32(edgeNorm, w, h, 0.9);
    const weighted = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const m = softMask ? softMask[i] : 1;
        const factor = bgKeep + (1 - bgKeep) * m;
        weighted[i] = smoothedEdges[i] * factor;
    }

    const edge = hysteresis(weighted, w, h, lo, hi);
    return removeSpecks(edge, w, h, minAreaFromSlider(specks, w, h));
}

// ---- skeletonisation (Zhang-Suen) ----

function skeletonize(bin, w, h) {
    const img = new Uint8Array(bin);
    let changed = true;
    while (changed) {
        changed = false;
        for (let pass = 0; pass < 2; pass++) {
            const toRemove = [];
            for (let y = 1; y < h - 1; y++) {
                for (let x = 1; x < w - 1; x++) {
                    const i = y * w + x;
                    if (!img[i]) continue;
                    const p2 = img[(y - 1) * w + x];
                    const p3 = img[(y - 1) * w + x + 1];
                    const p4 = img[y * w + x + 1];
                    const p5 = img[(y + 1) * w + x + 1];
                    const p6 = img[(y + 1) * w + x];
                    const p7 = img[(y + 1) * w + x - 1];
                    const p8 = img[y * w + x - 1];
                    const p9 = img[(y - 1) * w + x - 1];
                    const bp = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
                    if (bp < 2 || bp > 6) continue;
                    const a = (p2 === 0 && p3 === 1) + (p3 === 0 && p4 === 1)
                            + (p4 === 0 && p5 === 1) + (p5 === 0 && p6 === 1)
                            + (p6 === 0 && p7 === 1) + (p7 === 0 && p8 === 1)
                            + (p8 === 0 && p9 === 1) + (p9 === 0 && p2 === 1);
                    if (a !== 1) continue;
                    if (pass === 0) {
                        if ((p2 * p4 * p6) !== 0) continue;
                        if ((p4 * p6 * p8) !== 0) continue;
                    } else {
                        if ((p2 * p4 * p8) !== 0) continue;
                        if ((p2 * p6 * p8) !== 0) continue;
                    }
                    toRemove.push(i);
                }
            }
            if (toRemove.length) {
                for (const i of toRemove) img[i] = 0;
                changed = true;
            }
        }
    }
    return img;
}

function pruneJunctionSpurs(skel, w, h, maxSpurLen = 4) {
    const out = new Uint8Array(skel);
    for (let iter = 0; iter < 3; iter++) {
        let removedAny = false;
        const endpoints = [];
        for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
                const i = y * w + x;
                if (!out[i]) continue;
                let deg = 0;
                for (let dy = -1; dy <= 1; dy++)
                    for (let dx = -1; dx <= 1; dx++)
                        if (dx || dy) deg += out[(y + dy) * w + (x + dx)];
                if (deg === 1) endpoints.push(i);
            }
        }
        for (const start of endpoints) {
            if (!out[start]) continue;
            const chain = [start];
            let cur = start;
            let prev = -1;
            let hitJunction = false;

            for (let step = 0; step < maxSpurLen; step++) {
                const y = (cur / w) | 0, x = cur - y * w;
                let next = -1, deg = 0;
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        const nx = x + dx, ny = y + dy;
                        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                        const q = ny * w + nx;
                        if (!out[q] || q === prev) continue;
                        deg++;
                        if (next < 0) next = q;
                    }
                }
                if (deg >= 2) {
                    hitJunction = true;
                    break;
                }
                if (deg === 0 || next < 0) break;
                chain.push(next);
                prev = cur;
                cur = next;
            }

            if (hitJunction && chain.length <= maxSpurLen) {
                for (const c of chain) out[c] = 0;
                removedAny = true;
            }
        }
        if (!removedAny) break;
    }
    return out;
}

// ---- skeleton -> polylines ----

function traceSkeletonToPolylines(skel, w, h) {
    const n = w * h;
    const visited = new Uint8Array(n);
    const junction = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x;
            if (!skel[i]) continue;
            let deg = 0;
            for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++)
                    if (dx || dy) deg += skel[(y + dy) * w + (x + dx)];
            if (deg >= 3) junction[i] = 1;
        }
    }
    const polys = [];

    const neighbours = (i) => {
        const y = (i / w) | 0, x = i - y * w;
        const out = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                const q = ny * w + nx;
                if (skel[q]) out.push(q);
            }
        }
        return out;
    };

    const walkBranch = (start) => {
        const pts = [start];
        visited[start] = 1;
        let prev = -1, cur = start;
        const isJunctionStart = !!junction[start];
        while (true) {
            const nb = neighbours(cur);
            if (!isJunctionStart && pts.length > 2 && nb.includes(start)) {
                return { pts, closed: true };
            }
            const nexts = nb.filter(p => p !== prev && (!visited[p] || junction[p]));
            let next = -1;
            for (const p of nexts) {
                if (!visited[p]) { next = p; break; }
            }
            if (next < 0) {
                return { pts, closed: false };
            }
            if (junction[next] && next !== start) {
                pts.push(next);
                return { pts, closed: false };
            }
            pts.push(next);
            visited[next] = 1;
            prev = cur;
            cur = next;
        }
    };

    for (let i = 0; i < n; i++) {
        if (!skel[i] || visited[i] || junction[i]) continue;
        if (neighbours(i).length === 1) {
            polys.push(walkBranch(i));
        }
    }
    for (let i = 0; i < n; i++) {
        if (!skel[i] || visited[i] || !junction[i]) continue;
        for (const p of neighbours(i)) {
            if (visited[p]) continue;
            const r = walkBranch(p);
            if (r.pts.length >= 2) polys.push(r);
        }
    }
    for (let i = 0; i < n; i++) {
        if (!skel[i] || visited[i]) continue;
        const r = walkBranch(i);
        if (r.pts.length >= 3) polys.push(r);
    }

    return polys.map(p => ({
        pts: p.pts.map(idx => [idx % w, (idx / w) | 0]),
        closed: p.closed
    }));
}

// ---- polyline processing ----

function polylineLength(pts) {
    let len = 0;
    for (let i = 1; i < pts.length; i++) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dy = pts[i][1] - pts[i - 1][1];
        len += Math.sqrt(dx * dx + dy * dy);
    }
    return len;
}

function simplifyDP(pts, eps) {
    if (pts.length < 3) return pts.slice();
    const keep = new Uint8Array(pts.length);
    keep[0] = 1;
    keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
        const [a, b] = stack.pop();
        let maxD = 0, idx = -1;
        const ax = pts[a][0], ay = pts[a][1];
        const bx = pts[b][0], by = pts[b][1];
        const dx = bx - ax, dy = by - ay;
        const len2 = dx * dx + dy * dy || 1;
        for (let i = a + 1; i < b; i++) {
            const px = pts[i][0], py = pts[i][1];
            const t = ((px - ax) * dx + (py - ay) * dy) / len2;
            const cx = ax + t * dx, cy = ay + t * dy;
            const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
            if (d2 > maxD) { maxD = d2; idx = i; }
        }
        if (idx >= 0 && Math.sqrt(maxD) > eps) {
            keep[idx] = 1;
            stack.push([a, idx]);
            stack.push([idx, b]);
        }
    }
    const out = [];
    for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
    return out;
}

function chaikin(pts, closed, passes) {
    let cur = pts.map(p => [p[0], p[1]]);
    for (let pass = 0; pass < passes; pass++) {
        if (cur.length < 3) return cur;
        const next = [];
        const N = cur.length;
        if (closed) {
            for (let i = 0; i < N; i++) {
                const a = cur[i], b = cur[(i + 1) % N];
                next.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
                next.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
            }
        } else {
            next.push(cur[0]);
            for (let i = 0; i < N - 1; i++) {
                const a = cur[i], b = cur[i + 1];
                next.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
                next.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
            }
            next.push(cur[N - 1]);
        }
        cur = next;
    }
    return cur;
}

function joinPolylines(polys) {
    let merged = true;
    while (merged) {
        merged = false;
        for (let i = 0; i < polys.length; i++) {
            for (let j = i + 1; j < polys.length; j++) {
                const a = polys[i];
                const b = polys[j];
                const combos = [
                    { aEnd: a.pts[a.pts.length - 1], bEnd: b.pts[0], aRev: false, bRev: false },
                    { aEnd: a.pts[a.pts.length - 1], bEnd: b.pts[b.pts.length - 1], aRev: false, bRev: true },
                    { aEnd: a.pts[0], bEnd: b.pts[0], aRev: true, bRev: false },
                    { aEnd: a.pts[0], bEnd: b.pts[b.pts.length - 1], aRev: true, bRev: true },
                ];
                let matched = null;
                for (const c of combos) {
                    if (c.aEnd[0] === c.bEnd[0] && c.aEnd[1] === c.bEnd[1]) {
                        const aIdx = c.aRev ? 1 : a.pts.length - 2;
                        const bIdx = c.bRev ? b.pts.length - 2 : 1;
                        const aDir = [c.aEnd[0] - a.pts[aIdx][0], c.aEnd[1] - a.pts[aIdx][1]];
                        const bDir = [b.pts[bIdx][0] - c.bEnd[0], b.pts[bIdx][1] - c.bEnd[1]];
                        const dot = aDir[0] * bDir[0] + aDir[1] * bDir[1];
                        if (dot > -0.5) { 
                            matched = c;
                            break;
                        }
                    }
                }
                if (matched) {
                    let ptsA = matched.aRev ? [...a.pts].reverse() : a.pts;
                    let ptsB = matched.bRev ? [...b.pts].reverse() : b.pts;
                    polys[i] = { pts: ptsA.concat(ptsB.slice(1)), closed: false };
                    polys.splice(j, 1);
                    merged = true;
                    j = i;
                }
            }
        }
    }
    return polys;
}

// ---- full pipeline from cached edge map ----

function buildStrokes({ edgeNorm, softMask, w, h, detail, specks, minLen, bgKeep }) {
    const edge = computeEdgeMask({ edgeNorm, softMask, w, h, detail, specks, bgKeep });
    let skel = skeletonize(edge, w, h);
    
    let rawPolys = traceSkeletonToPolylines(skel, w, h);
    rawPolys = joinPolylines(rawPolys);

    const strokes = [];

    for (const r of rawPolys) {
        const pts = r.pts;
        if (pts.length < 2) continue;
        
        if (polylineLength(pts) < minLen) continue;

        const simplified = simplifyDP(pts, 1.8);
        const smoothed = chaikin(simplified, r.closed, 2);
        if (smoothed.length >= 2) {
            strokes.push({ pts: smoothed, closed: r.closed });
        }
    }
    return strokes;
}
// </PURE>

// ---------- DOM + pipeline ----------

const fileInput = document.getElementById('fileInput');
const processBtn = document.getElementById('processBtn');
const statusEl = document.getElementById('status');
const fgCanvas = document.getElementById('foregroundCanvas');
const outCanvas = document.getElementById('outputCanvas');
const downloadBtn = document.getElementById('downloadBtn');
const downloadA4Btn = document.getElementById('downloadA4Btn');
const progressContainer = document.getElementById('progressContainer');
const progressFill = document.getElementById('progressFill');
const debugLog = document.getElementById('debugLog');

const detailEl = document.getElementById('detail');
const specksEl = document.getElementById('specks');
const minLenEl = document.getElementById('minLen');
const thickEl = document.getElementById('thick');
const useBgEl = document.getElementById('useBg');
const bgKeepEl = document.getElementById('bgKeep');
const smoothEl = document.getElementById('smooth');

const detailVal = document.getElementById('detailVal');
const specksVal = document.getElementById('specksVal');
const minLenVal = document.getElementById('minLenVal');
const thickVal = document.getElementById('thickVal');
const bgKeepVal = document.getElementById('bgKeepVal');
const smoothVal = document.getElementById('smoothVal');
const tunableEls = [detailEl, specksEl, minLenEl, thickEl, useBgEl, bgKeepEl, smoothEl];

const fgCtx = fgCanvas.getContext('2d');
const outCtx = outCanvas.getContext('2d');

let uploadedImageBlob = null;
let teedSession = null;
let birefnetSession = null;
let cache = null;
let generation = 0;
let pending = 0;
let taskChain = Promise.resolve();
let renderQueued = false;

function logDebug(msg) {
    console.log(msg);
    debugLog.value += msg + '\n';
    debugLog.scrollTop = debugLog.scrollHeight;
}

function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
}

function releaseCanvas(c) { c.width = 0; c.height = 0; }

function setProgress(pct) {
    progressFill.style.width = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
}

function stretchRGBA(rgba, w, h, dw, dh) {
    const a = makeCanvas(w, h);
    a.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
    const b = makeCanvas(dw, dh);
    const bctx = b.getContext('2d');
    bctx.imageSmoothingEnabled = true;
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(a, 0, 0, dw, dh);
    const out = bctx.getImageData(0, 0, dw, dh).data;
    releaseCanvas(a);
    releaseCanvas(b);
    return out;
}

function readParams() {
    return {
        detail: Number(detailEl.value),
        specks: Number(specksEl.value),
        minLen: Number(minLenEl.value),
        thickness: Number(thickEl.value),
        useBG: useBgEl.checked,
        bgKeep: Number(bgKeepEl.value) / 100,
    };
}

function updateLabels() {
    detailVal.textContent = detailEl.value;
    specksVal.textContent = `${(Number(specksEl.value) / 10).toFixed(2)}% of image`;
    minLenVal.textContent = `${minLenEl.value} px`;
    thickVal.textContent = `${thickEl.value} px`;
    bgKeepVal.textContent = `${bgKeepEl.value}%`;
    smoothVal.textContent = `${smoothEl.value} px`;
}

function refreshControls() {
    const busy = pending > 0;
    const ready = !!cache && !busy;
    for (const el of tunableEls) el.disabled = !ready;
    bgKeepEl.disabled = !ready || !useBgEl.checked;
    processBtn.disabled = busy || !uploadedImageBlob || !teedSession || !birefnetSession;
    downloadBtn.disabled = busy || !cache;
    downloadA4Btn.disabled = busy || !cache;
    progressContainer.classList.toggle('hidden', !busy);
}

function enqueue(task) {
    pending++;
    refreshControls();
    const run = taskChain.then(task);
    taskChain = run.catch(() => {}).then(() => {
        pending--;
        refreshControls();
    });
    return run;
}

function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        renderFromCache();
    });
}

function paintStrokes(strokes, W, H, thickness) {
    const outW = W * OUTPUT_SCALE, outH = H * OUTPUT_SCALE;
    if (outCanvas.width !== outW || outCanvas.height !== outH) {
        outCanvas.width = outW;
        outCanvas.height = outH;
    }
    outCtx.fillStyle = '#ffffff';
    outCtx.fillRect(0, 0, outW, outH);
    outCtx.strokeStyle = '#000000';
    outCtx.lineWidth = thickness;
    outCtx.lineCap = 'round';
    outCtx.lineJoin = 'round';

    const edgePath = new Path2D();
    for (const s of strokes) {
        const pts = s.pts;
        if (pts.length < 2) continue;
        edgePath.moveTo(pts[0][0] * OUTPUT_SCALE, pts[0][1] * OUTPUT_SCALE);
        for (let i = 1; i < pts.length; i++) {
            edgePath.lineTo(pts[i][0] * OUTPUT_SCALE, pts[i][1] * OUTPUT_SCALE);
        }
        if (s.closed) edgePath.closePath();
    }
    outCtx.stroke(edgePath);

    const img = outCtx.getImageData(0, 0, outW, outH);
    const px = img.data;
    for (let i = 0; i < px.length; i += 4) {
        const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        const v = lum < 140 ? 0 : 255;
        px[i] = v;
        px[i + 1] = v;
        px[i + 2] = v;
        px[i + 3] = 255;
    }
    outCtx.putImageData(img, 0, 0);
}

function renderFromCache() {
    const c = cache;
    if (!c) return;
    const p = readParams();
    const useBG = p.useBG && c.hasBg;
    const key = useBG ? 'bg' : 'free';
    if (!c.masks[key]) {
        c.masks[key] = buildSoftMask(c.fgAlphaFull, c.W, c.H, useBG);
    }
    const softMask = c.masks[key];
    const effectiveBgKeep = useBG ? p.bgKeep : 1.0;

    const strokeKey = `${p.detail}|${p.specks}|${p.minLen}|${useBG}|${effectiveBgKeep}`;
    if (!c.strokesCache) c.strokesCache = {};
    if (!c.strokesCache[strokeKey]) {
        c.strokesCache[strokeKey] = buildStrokes({
            edgeNorm: c.edgeNorm,
            softMask,
            w: c.W,
            h: c.H,
            detail: p.detail,
            specks: p.specks,
            minLen: p.minLen,
            bgKeep: effectiveBgKeep,
        });
    }
    paintStrokes(c.strokesCache[strokeKey], c.W, c.H, p.thickness);
}

async function runTeed(rgba, w, h) {
    const tensor = new ort.Tensor('float32', rgbaToCHW(rgba, w, h), [1, 3, h, w]);
    const feeds = {};
    feeds[teedSession.inputNames[0]] = tensor;
    const results = await teedSession.run(feeds);
    const out = results[teedSession.outputNames[0]];
    const dims = out.dims;
    const oh = dims[dims.length - 2], ow = dims[dims.length - 1];
    logDebug(`TEED Inference OK at ${w}x${h}. Output type: ${out.type}, dims [${dims.join(', ')}]`);
    const norm = minMaxNormalize(out.data);
    if (norm.length !== oh * ow) {
        throw new Error(`unexpected output size ${norm.length} for dims [${dims.join(', ')}]`);
    }
    return { norm, w: ow, h: oh };
}

async function inferEdges(rgba, W, H, blurR) {
    const input = blurR > 0 ? boxBlurRGBA(rgba, W, H, blurR) : rgba;
    logDebug(`TEED input ${W}x${H}${blurR > 0 ? `, texture blur ${blurR}px (3-pass box)` : ''}`);
    let r;
    try {
        r = await runTeed(input, W, H);
    } catch (e) {
        logDebug(`TEED run at ${W}x${H} failed: ${e.message}`);
        logDebug(`Retrying at ${TEED_FALLBACK}x${TEED_FALLBACK} (stretched), then upsampling.`);
        const small = stretchRGBA(input, W, H, TEED_FALLBACK, TEED_FALLBACK);
        r = await runTeed(small, TEED_FALLBACK, TEED_FALLBACK);
    }
    if (r.w === W && r.h === H) return r.norm;
    logDebug(`Upsampling edge map ${r.w}x${r.h} -> ${W}x${H} (bilinear).`);
    return bilinearResample(r.norm, r.w, r.h, W, H);
}

async function runBiRefNet(rgba, W, H) {
    // Resize the full crop to 1024x1024 for BiRefNet
    const resized = stretchRGBA(rgba, W, H, BIREFNET_SIZE, BIREFNET_SIZE);
    const tensor = new ort.Tensor('float32', rgbaToCHWNormalized(resized, BIREFNET_SIZE, BIREFNET_SIZE), [1, 3, BIREFNET_SIZE, BIREFNET_SIZE]);
    const feeds = {};
    feeds[birefnetSession.inputNames[0]] = tensor;
    
    const results = await birefnetSession.run(feeds);
    const out = results[birefnetSession.outputNames[0]];
    
    logDebug(`BiRefNet Inference OK. Output dims [${out.dims.join(', ')}]`);
    
    // BiRefNet outputs [1, 1, 1024, 1024], normalized 0-1
    const maskRaw = out.data;
    const mask = new Float32Array(BIREFNET_SIZE * BIREFNET_SIZE);
    for (let i = 0; i < mask.length; i++) {
        mask[i] = Math.max(0, Math.min(1, maskRaw[i]));
    }

    // Resize mask back to our W x H grid
    const maskResampled = bilinearResample(mask, BIREFNET_SIZE, BIREFNET_SIZE, W, H);
    
    // Convert to Uint8Array for compatibility with buildSoftMask
    const alphaFull = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
        alphaFull[i] = Math.round(maskResampled[i] * 255);
    }
    return alphaFull;
}

async function runPipeline(useBG, reason) {
    const file = uploadedImageBlob;
    const myGen = generation;
    if (!file || !teedSession) return;
    const blurR = Number(smoothEl.value);
    const resources = [];
    let origBmp = null;
    try {
        setProgress(0);
        logDebug(`--- ${reason}: background suppression ${useBG ? 'ON' : 'OFF'}, texture blur ${blurR}px ---`);

        origBmp = await createImageBitmap(file);
        const origW = origBmp.width, origH = origBmp.height;
        const { W, H } = inferenceSize(origW, origH);
        logDebug(`Original ${origW}x${origH}; full-frame TEED size ${W}x${H}`);

        const fullCanvas = makeCanvas(W, H);
        resources.push(fullCanvas);
        const cctx = fullCanvas.getContext('2d');
        cctx.imageSmoothingEnabled = true;
        cctx.imageSmoothingQuality = 'high';
        cctx.fillStyle = '#ffffff';
        cctx.fillRect(0, 0, W, H);
        cctx.drawImage(origBmp, 0, 0, origW, origH, 0, 0, W, H);
        const imgRGBA = cctx.getImageData(0, 0, W, H).data;
        origBmp.close();
        origBmp = null;

        let fgAlphaFull = null;
        let hasBg = false;
        if (useBG) {
            statusEl.textContent = 'Detecting subject mask (BiRefNet)...';
            logDebug('Starting BiRefNet segmentation...');
            fgAlphaFull = await runBiRefNet(imgRGBA, W, H);
            
            // Draw a quick preview of the mask
            const previewCanvas = makeCanvas(W, H);
            const pctx = previewCanvas.getContext('2d');
            const previewImg = pctx.createImageData(W, H);
            for (let i = 0; i < W * H; i++) {
                previewImg.data[i * 4] = 255;
                previewImg.data[i * 4 + 1] = 255;
                previewImg.data[i * 4 + 2] = 255;
                previewImg.data[i * 4 + 3] = fgAlphaFull[i];
            }
            pctx.putImageData(previewImg, 0, 0);
            fgCanvas.width = W;
            fgCanvas.height = H;
            fgCtx.fillStyle = '#ffffff';
            fgCtx.fillRect(0, 0, W, H);
            fgCtx.drawImage(previewCanvas, 0, 0);
            fgCanvas.classList.remove('hidden');
            releaseCanvas(previewCanvas);

            hasBg = true;
            setProgress(70);
        }

        statusEl.textContent = 'Processing edges with TEED...';
        setProgress(75);
        const edgeNorm = await inferEdges(imgRGBA, W, H, blurR);
        setProgress(95);

        if (myGen !== generation) {
            logDebug('Input changed during processing; result discarded.');
            return;
        }

        cache = { hasBg, W, H, imgRGBA, edgeNorm, fgAlphaFull, masks: {}, strokesCache: {} };
        renderFromCache();
        setProgress(100);
        logDebug('Rendering complete.');
        statusEl.textContent = 'Done! Adjust the sliders to tune the lines.';
    } catch (err) {
        console.error(err);
        logDebug(`Pipeline Error: ${err.message}`);
        statusEl.textContent = 'Error: ' + err.message;
    } finally {
        if (origBmp) origBmp.close();
        resources.forEach(releaseCanvas);
        refreshControls();
    }
}

async function reinferFromCache(blurR) {
    const c = cache;
    const myGen = generation;
    if (!c || !teedSession) return;
    try {
        statusEl.textContent = 'Re-running TEED with texture smoothing...';
        setProgress(10);
        logDebug(`--- Re-run TEED: texture blur ${blurR}px ---`);
        const edgeNorm = await inferEdges(c.imgRGBA, c.W, c.H, blurR);
        if (myGen !== generation || cache !== c) return;
        c.edgeNorm = edgeNorm;
        c.strokesCache = {};
        renderFromCache();
        setProgress(100);
        statusEl.textContent = 'Done!';
    } catch (err) {
        console.error(err);
        logDebug(`Re-run Error: ${err.message}`);
        statusEl.textContent = 'Error: ' + err.message;
    }
}

async function initONNX() {
    try {
        statusEl.textContent = 'Loading ONNX models...';
        logDebug('Initializing ONNX Runtime...');
        ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/';
        
        const TEED_URL = './models/teed.onnx'; 
        const BIREFNET_URL = 'https://huggingface.co/jiabins0303/birefnet-lite-1024-webgpu/resolve/main/onnx/model_fp16.onnx';

        logDebug('Loading TEED...');
        teedSession = await ort.InferenceSession.create(TEED_URL, {
            executionProviders: ['webgpu', 'wasm'],
            graphOptimizationLevel: 'all'
        });
        logDebug('TEED loaded successfully.');

        logDebug('Loading BiRefNet-lite...');
        birefnetSession = await ort.InferenceSession.create(BIREFNET_URL, {
            executionProviders: ['webgpu', 'wasm'],
            graphOptimizationLevel: 'all'
        });
        logDebug('BiRefNet loaded successfully.');
        logDebug(`BiRefNet Input Names: ${birefnetSession.inputNames.join(', ')}`);
        logDebug(`BiRefNet Output Names: ${birefnetSession.outputNames.join(', ')}`);

        statusEl.textContent = 'Models ready. Select an image.';
    } catch (e) {
        console.error(e);
        logDebug(`Error loading ONNX model: ${e.message}`);
        statusEl.textContent = 'Error loading ONNX model. Check debug log.';
    }
    refreshControls();
}

fileInput.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    generation++;
    uploadedImageBlob = file;
    cache = null;
    debugLog.value = '';
    fgCanvas.classList.add('hidden');
    statusEl.textContent = 'Image loaded. Click Generate.';
    refreshControls();
});

processBtn.addEventListener('click', () => {
    if (!uploadedImageBlob || !teedSession || !birefnetSession) return;
    debugLog.value = '';
    enqueue(() => runPipeline(useBgEl.checked, 'Generate'));
});

for (const el of [detailEl, specksEl, minLenEl, bgKeepEl]) {
    el.addEventListener('input', () => { updateLabels(); scheduleRender(); });
}

thickEl.addEventListener('input', () => { updateLabels(); scheduleRender(); });

smoothEl.addEventListener('input', updateLabels);
smoothEl.addEventListener('change', () => {
    updateLabels();
    if (!cache) return;
    enqueue(() => reinferFromCache(Number(smoothEl.value)));
});

useBgEl.addEventListener('change', () => {
    refreshControls();
    if (!cache) return;
    if (useBgEl.checked && !cache.hasBg) {
        enqueue(() => runPipeline(true, 'Background suppression enabled'));
    } else {
        scheduleRender();
    }
});

downloadBtn.addEventListener('click', () => {
    outCanvas.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'coloring-page.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
});

downloadA4Btn.addEventListener('click', () => {
    if (!outCanvas.width || !outCanvas.height) return;
    const isLandscape = outCanvas.width > outCanvas.height;
    const a4W = isLandscape ? 3508 : 2480;
    const a4H = isLandscape ? 2480 : 3508;
    const margin = 160;

    const a4Canvas = makeCanvas(a4W, a4H);
    const a4Ctx = a4Canvas.getContext('2d');
    a4Ctx.fillStyle = '#ffffff';
    a4Ctx.fillRect(0, 0, a4W, a4H);

    const availW = a4W - margin * 2;
    const availH = a4H - margin * 2;
    const ratio = Math.min(availW / outCanvas.width, availH / outCanvas.height);
    const drawW = outCanvas.width * ratio;
    const drawH = outCanvas.height * ratio;
    const x = (a4W - drawW) / 2;
    const y = (a4H - drawH) / 2;

    a4Ctx.imageSmoothingEnabled = false;
    a4Ctx.drawImage(outCanvas, x, y, drawW, drawH);

    a4Canvas.toBlob((blob) => {
        releaseCanvas(a4Canvas);
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'coloring-page-a4.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
});

updateLabels();
refreshControls();
initONNX();