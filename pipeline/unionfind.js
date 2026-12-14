/**
 * Disjoint-set forest over a single Int32Array, using the
 * negative-size-in-root trick: a root stores `-size`, every non-root stores
 * its parent index. No second array, no separate size table.
 *
 * Stage 5 needs this for connected-component cleanup (pinhole fill and speck
 * removal) at 8.4 M pixels, where an object-per-node or Map-based union-find
 * would dominate the frame budget.
 *
 * No DOM.
 */

/**
 * @param {number} n number of elements
 * @returns {Int32Array} every element a singleton root of size 1 (stored as -1)
 */
export function createUnionFind(n) {
    const uf = new Int32Array(n);
    uf.fill(-1);
    return uf;
}

/** Find with path halving. */
export function find(uf, x) {
    while (uf[x] >= 0) {
        const parent = uf[x];
        if (uf[parent] >= 0) uf[x] = uf[parent];
        x = parent;
    }
    return x;
}

/** Union by size (the more negative root wins). Returns the new root. */
export function union(uf, a, b) {
    let ra = find(uf, a);
    let rb = find(uf, b);
    if (ra === rb) return ra;
    if (uf[ra] > uf[rb]) {
        const t = ra;
        ra = rb;
        rb = t;
    }
    uf[ra] += uf[rb];
    uf[rb] = ra;
    return ra;
}

/** Size of the set containing `x`. */
export function size(uf, x) {
    return -uf[find(uf, x)];
}

/**
 * Two-pass 8- or 4-connected component labelling.
 *
 * Provisional labels written in pass 1 are always a root index (or the pixel's
 * own index for a fresh component), so a neighbour is merged via its *stored
 * label*, never via its raw index — the two differ as soon as that pixel's
 * component has been absorbed into an earlier one.
 *
 * @param {Uint8Array|Uint8ClampedArray} bin non-zero = foreground
 * @param {number} w
 * @param {number} h
 * @param {boolean} eight true = 8-connected, false = 4-connected
 * @returns {{labels: Int32Array, count: number, sizes: Int32Array}}
 *   `labels` is 0 for background and 1..count for components, numbered in
 *   raster order of first appearance; `sizes` is indexed by label (0 unused).
 */
export function labelComponents(bin, w, h, eight) {
    const n = w * h;
    const uf = createUnionFind(n);
    const labels = new Int32Array(n);
    const cand = new Int32Array(4);

    for (let y = 0; y < h; y++) {
        const base = y * w;
        for (let x = 0; x < w; x++) {
            const i = base + x;
            if (!bin[i]) continue;

            // Neighbours already visited in raster order.
            let c = 0;
            if (x > 0 && bin[i - 1]) cand[c++] = labels[i - 1];
            if (y > 0 && bin[i - w]) cand[c++] = labels[i - w];
            if (eight) {
                if (x > 0 && y > 0 && bin[i - w - 1]) cand[c++] = labels[i - w - 1];
                if (x < w - 1 && y > 0 && bin[i - w + 1]) cand[c++] = labels[i - w + 1];
            }

            if (c === 0) {
                labels[i] = i;
                continue;
            }

            let root = find(uf, cand[0]);
            for (let m = 1; m < c; m++) root = union(uf, root, cand[m]);
            labels[i] = root;
        }
    }

    // Compact roots to 1..count.
    //
    // A Map rather than an Int32Array(n) remap table: the number of components
    // in a line drawing is thousands at most, while a third full-size Int32Array
    // at 8.4 M pixels would cost another 33.7 MB for no benefit.
    const remap = new Map();
    let count = 0;
    for (let i = 0; i < n; i++) {
        if (!bin[i]) {
            labels[i] = 0;
            continue;
        }
        const root = find(uf, labels[i]);
        let label = remap.get(root);
        if (label === undefined) {
            label = ++count;
            remap.set(root, label);
        }
        labels[i] = label;
    }

    const sizes = new Int32Array(count + 1);
    for (let i = 0; i < n; i++) {
        const l = labels[i];
        if (l) sizes[l]++;
    }

    return { labels, count, sizes };
}
