import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
    loadModelBytes,
    verifyModelBytes,
    openModelCache,
    ModelError,
    MODEL_ERROR_CODES,
} from '../pipeline/model-store.js';

function streamResponse(bytes, { status = 200, chunkSize = 7 } = {}) {
    const stream = new ReadableStream({
        start(controller) {
            for (let i = 0; i < bytes.length; i += chunkSize) {
                controller.enqueue(bytes.subarray(i, i + chunkSize));
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status,
        headers: { 'content-length': String(bytes.length) },
    });
}

function fakeCache() {
    const map = new Map();
    return {
        async match(url) {
            return map.get(url);
        },
        async put(url, response) {
            map.set(url, response);
        },
        _map: map,
    };
}

test('loadModelBytes streams a response and reports monotonic progress', async () => {
    const payload = new Uint8Array(100).map((_, i) => i);
    const seen = [];

    const bytes = await loadModelBytes('https://x/model.onnx', {
        fetchImpl: async () => streamResponse(payload),
        onProgress: (loaded, total) => seen.push([loaded, total]),
    });

    assert.deepEqual(Array.from(bytes), Array.from(payload));
    assert.ok(seen.length > 1, 'progress must be reported during the stream, not only at the end');
    for (let i = 1; i < seen.length; i++) {
        assert.ok(seen[i][0] >= seen[i - 1][0], 'progress must not go backwards');
    }
    assert.equal(seen.at(-1)[0], 100);
    assert.equal(seen.at(-1)[1], 100);
});

test('a cached model is returned without touching the network', async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const cache = fakeCache();
    let fetches = 0;

    await loadModelBytes('https://x/m.onnx', {
        fetchImpl: async () => {
            fetches++;
            return streamResponse(payload);
        },
        cache,
    });
    assert.equal(fetches, 1);

    const again = await loadModelBytes('https://x/m.onnx', {
        fetchImpl: async () => {
            fetches++;
            return streamResponse(payload);
        },
        cache,
    });

    assert.equal(fetches, 1, 'the second load must come from the cache');
    assert.deepEqual(Array.from(again), [1, 2, 3, 4]);
});

test('404 is reported as not-found rather than a generic network error', async () => {
    await assert.rejects(
        loadModelBytes('https://x/missing.onnx', {
            fetchImpl: async () => new Response('nope', { status: 404 }),
        }),
        (err) => err instanceof ModelError && err.code === MODEL_ERROR_CODES.NOT_FOUND
    );
});

test('other HTTP failures are network errors naming the status', async () => {
    await assert.rejects(
        loadModelBytes('https://x/m.onnx', {
            fetchImpl: async () => new Response('boom', { status: 503 }),
        }),
        (err) => err instanceof ModelError && err.code === MODEL_ERROR_CODES.NETWORK && /503/.test(err.message)
    );
});

test('a thrown fetch is wrapped, not leaked', async () => {
    await assert.rejects(
        loadModelBytes('https://x/m.onnx', {
            fetchImpl: async () => {
                throw new Error('offline');
            },
        }),
        (err) => err.code === MODEL_ERROR_CODES.NETWORK && /offline/.test(err.message)
    );
});

test('an empty body is rejected', async () => {
    await assert.rejects(
        loadModelBytes('https://x/m.onnx', {
            fetchImpl: async () => streamResponse(new Uint8Array(0)),
        }),
        (err) => err.code === MODEL_ERROR_CODES.EMPTY
    );
});

test('a broken cache never blocks a load', async () => {
    const payload = new Uint8Array([9, 9, 9]);
    const bytes = await loadModelBytes('https://x/m.onnx', {
        fetchImpl: async () => streamResponse(payload),
        cache: {
            match: async () => {
                throw new Error('cache exploded');
            },
            put: async () => {
                throw new Error('quota exceeded');
            },
        },
    });
    assert.deepEqual(Array.from(bytes), [9, 9, 9]);
});

test('openModelCache degrades to null without the Cache API', async () => {
    assert.equal(await openModelCache(undefined), null);
    assert.equal(await openModelCache({}), null);
    assert.equal(await openModelCache({ open: async () => { throw new Error('denied'); } }), null);

    const fake = { marker: true };
    assert.deepEqual(await openModelCache({ open: async () => fake }), fake);
});

test('verifyModelBytes checks length and hash', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const row = { id: 'tiny', bytes: payload.length, sha256 };

    const ok = await verifyModelBytes(payload, row, crypto.subtle);
    assert.equal(ok.verified, true);
    assert.equal(ok.digest, sha256);

    await assert.rejects(
        verifyModelBytes(payload.subarray(0, 4), row, crypto.subtle),
        /is 4 bytes, expected 5/
    );

    await assert.rejects(
        verifyModelBytes(payload, { ...row, sha256: '0'.repeat(64) }, crypto.subtle),
        /failed its hash check/
    );
});

test('verifyModelBytes accepts on length alone when WebCrypto is absent, and says so', async () => {
    const payload = new Uint8Array([1, 2, 3]);
    const row = { id: 'tiny', bytes: 3, sha256: 'whatever' };
    const result = await verifyModelBytes(payload, row, undefined);
    assert.equal(result.verified, false);
    assert.equal(result.digest, null);
});

test('isCached reports presence without reading the body', async () => {
    const { isCached } = await import('../pipeline/model-store.js');
    let read = false;
    const cache = {
        async match() {
            return {
                async arrayBuffer() {
                    read = true;
                    return new ArrayBuffer(0);
                },
            };
        },
    };
    assert.equal(await isCached('https://x/m.onnx', { cache }), true);
    assert.equal(read, false, 'presence check must not read the bytes');
    assert.equal(await isCached('https://x/m.onnx', { cache: { match: async () => undefined } }), false);
    assert.equal(await isCached('https://x/m.onnx', { cache: null }), false);
    assert.equal(
        await isCached('https://x/m.onnx', { cache: { match: async () => { throw new Error('x'); } } }),
        false
    );
});
