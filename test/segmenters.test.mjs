import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    SEGMENTERS,
    DEFAULT_SEGMENTER_ID,
    getSegmenter,
    modelUrl,
    isPermissive,
} from '../pipeline/segmenters.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('every registry row matches models.lock.json exactly', async () => {
    const lock = JSON.parse(await readFile(join(ROOT, 'models.lock.json'), 'utf8'));

    for (const row of SEGMENTERS) {
        const pinned = lock.models[row.id];
        assert.ok(pinned, `${row.id} is in the registry but not in models.lock.json`);
        assert.equal(row.repo, pinned.repo, `${row.id}: repo`);
        assert.equal(row.revision, pinned.revision, `${row.id}: revision`);
        assert.equal(row.file, pinned.file, `${row.id}: file`);
        assert.equal(row.dest, pinned.dest, `${row.id}: dest`);
        assert.equal(row.bytes, pinned.bytes, `${row.id}: bytes`);
        assert.equal(row.sha256, pinned.sha256, `${row.id}: sha256`);
        assert.equal(row.license, pinned.license, `${row.id}: license`);
    }
});

test('the registry has no row that is not permitted to ship', () => {
    for (const row of SEGMENTERS) {
        assert.ok(isPermissive(row.license), `${row.id}: ${row.license} is not permissive`);
    }
    assert.equal(isPermissive('Apache-2.0'), true);
    assert.equal(isPermissive('MIT'), true);
    assert.equal(isPermissive('AGPL-3.0'), false);
    assert.equal(isPermissive('GPL-2.0'), false);
    assert.equal(isPermissive('CC-BY-NC-4.0'), false);
});

test('each row declares how to interpret its tensors', () => {
    for (const row of SEGMENTERS) {
        assert.ok(['unit', 'isnet'].includes(row.preprocess), `${row.id}: preprocess`);
        assert.ok(['sigmoid', 'raw'].includes(row.outputActivation), `${row.id}: activation`);
        assert.ok(Number.isInteger(row.inputEdge) && row.inputEdge >= 256, `${row.id}: inputEdge`);
    }
});

test('getSegmenter resolves by id and names the alternatives when it cannot', () => {
    assert.equal(getSegmenter('ormbg-uint8').id, 'ormbg-uint8');
    assert.equal(getSegmenter(DEFAULT_SEGMENTER_ID).id, DEFAULT_SEGMENTER_ID);
    assert.throws(() => getSegmenter('nope'), /unknown segmenter 'nope'.*ormbg-uint8/);
});

test('modelUrl is same-origin and respects the base', () => {
    const row = getSegmenter('ormbg-uint8');
    assert.equal(modelUrl(row), './vendor/models/ormbg-uint8.onnx');
    assert.equal(
        modelUrl(row, 'https://example.test/app/'),
        'https://example.test/app/vendor/models/ormbg-uint8.onnx'
    );
    assert.equal(
        modelUrl(row, 'https://example.test/app'),
        'https://example.test/app/vendor/models/ormbg-uint8.onnx'
    );
});
