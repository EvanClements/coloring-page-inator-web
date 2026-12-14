import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    createUnionFind,
    find,
    union,
    size,
    labelComponents,
} from '../pipeline/unionfind.js';

function grid(rows) {
    const h = rows.length;
    const w = rows[0].length;
    const bin = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) bin[y * w + x] = rows[y][x] === '#' ? 1 : 0;
    }
    return { bin, w, h };
}

/** Asserts the negative-size-in-root invariant across every element. */
function assertInvariant(uf) {
    const n = uf.length;
    let rooted = 0;
    for (let i = 0; i < n; i++) {
        if (uf[i] < 0) {
            rooted++;
            assert.equal(-uf[i], size(uf, i), `root ${i} size mismatch`);
        } else {
            assert.ok(uf[i] >= 0 && uf[i] < n, `bad parent at ${i}`);
            assert.ok(find(uf, i) !== i || uf[i] < 0, `non-root ${i} is its own find`);
        }
    }
    assert.ok(rooted >= 1);
}

test('fresh forests are all singletons of size 1', () => {
    const uf = createUnionFind(6);
    assert.equal(uf.length, 6);
    for (let i = 0; i < 6; i++) {
        assert.equal(find(uf, i), i);
        assert.equal(size(uf, i), 1);
    }
    assertInvariant(uf);
});

test('union merges roots and accumulates size', () => {
    const uf = createUnionFind(8);
    union(uf, 0, 1);
    union(uf, 1, 2);
    assert.equal(size(uf, 0), 3);
    assert.equal(size(uf, 2), 3);
    assert.equal(find(uf, 0), find(uf, 1));
    assert.equal(find(uf, 0), find(uf, 2));

    const r = union(uf, 2, 3);
    assert.equal(size(uf, 3), 4);
    assert.equal(find(uf, 3), r);
    assertInvariant(uf);
});

test('union of already-connected elements is a no-op', () => {
    const uf = createUnionFind(4);
    union(uf, 0, 1);
    const before = size(uf, 0);
    const root = union(uf, 1, 0);
    assert.equal(find(uf, 0), root);
    assert.equal(size(uf, 0), before);
    assertInvariant(uf);
});

test('root stores negative size, non-roots store a parent index', () => {
    const uf = createUnionFind(5);
    union(uf, 0, 1);
    union(uf, 0, 2);
    const root = find(uf, 0);
    assert.equal(uf[root], -3);
    for (const i of [0, 1, 2]) {
        if (i !== root) assert.ok(uf[i] >= 0);
    }
});

test('labelComponents: a fully set 3x3 is one component of size 9', () => {
    const { bin, w, h } = grid([
        '###',
        '###',
        '###',
    ]);
    const { labels, count, sizes } = labelComponents(bin, w, h, true);
    assert.equal(count, 1);
    assert.equal(sizes[1], 9);
    for (let i = 0; i < w * h; i++) assert.equal(labels[i], 1);
});

test('labelComponents: empty input yields zero components', () => {
    const { bin, w, h } = grid(['...', '...']);
    const { labels, count, sizes } = labelComponents(bin, w, h, true);
    assert.equal(count, 0);
    assert.equal(sizes.length, 1);
    for (let i = 0; i < w * h; i++) assert.equal(labels[i], 0);
});

test('labelComponents: 4- vs 8-connectivity diverge on a checkerboard', () => {
    const { bin, w, h } = grid([
        '#.#.#',
        '.#.#.',
        '#.#.#',
    ]);

    const four = labelComponents(bin, w, h, false);
    assert.equal(four.count, 8, '4-connected checkerboard must be isolated pixels');

    const eight = labelComponents(bin, w, h, true);
    assert.equal(eight.count, 1, '8-connected checkerboard must be one component');

    assert.equal(eight.sizes[1], 8);
});

test('labelComponents: two separate blobs are labelled in raster order', () => {
    const { bin, w, h } = grid([
        '##...',
        '##...',
        '...##',
        '...##',
    ]);
    const { labels, count, sizes } = labelComponents(bin, w, h, true);
    assert.equal(count, 2);
    assert.deepEqual(Array.from(sizes.slice(1)), [4, 4]);
    assert.equal(labels[0], 1);
    assert.equal(labels[h * w - 1], 2);
});

test('labelComponents: an L-shape diagonal join is connectivity-dependent', () => {
    // Two 2x2 blocks touching only at a corner.
    const { bin, w, h } = grid([
        '##..',
        '##..',
        '..##',
        '..##',
    ]);
    const four = labelComponents(bin, w, h, false);
    assert.equal(four.count, 2);

    const eight = labelComponents(bin, w, h, true);
    assert.equal(eight.count, 1, 'corner contact joins under 8-connectivity');
    assert.equal(eight.sizes[1], 8);
});

test('labelComponents: sizes sum to the foreground pixel count', () => {
    const { bin, w, h } = grid([
        '#..#.',
        '.##..',
        '....#',
        '###..',
        '.#...',
    ]);
    let fg = 0;
    for (let i = 0; i < w * h; i++) if (bin[i]) fg++;

    for (const eight of [false, true]) {
        const { labels, count, sizes } = labelComponents(bin, w, h, eight);
        let sum = 0;
        for (let l = 1; l <= count; l++) sum += sizes[l];
        assert.equal(sum, fg, `8-conn=${eight}: sizes do not account for all foreground`);

        let counted = 0;
        for (let i = 0; i < w * h; i++) if (labels[i]) counted++;
        assert.equal(counted, fg);
    }
});

test('labelComponents: a thin line that snakes back on itself is one component', () => {
    const { bin, w, h } = grid([
        '#####',
        '....#',
        '####.',
        '#....',
        '#####',
    ]);
    const eight = labelComponents(bin, w, h, true);
    assert.equal(eight.count, 1);
    assert.equal(eight.sizes[1], 16);
});
