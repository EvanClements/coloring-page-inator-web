import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../pipeline/worker-runtime.js';
import { IN, OUT } from '../pipeline/protocol.js';
import { getSegmenter } from '../pipeline/segmenters.js';

function fakeScope({ gpu, adapter = null } = {}) {
    const messages = [];
    const listeners = new Map();

    const scope = {
        navigator: gpu === undefined ? {} : { gpu },
        postMessage(message) {
            messages.push(message);
        },
        addEventListener(type, fn) {
            listeners.set(type, fn);
        },
        removeEventListener(type) {
            listeners.delete(type);
        },
    };

    if (adapter) {
        scope.navigator.gpu = { requestAdapter: async () => adapter };
    }

    const byType = (type) => messages.filter((m) => m.type === type);
    return { scope, messages, listeners, byType };
}

function fakePlatform({ srcW = 800, srcH = 600 } = {}) {
    const bitmap = { width: srcW, height: srcH, closed: false, close() { this.closed = true; } };
    return {
        decode: async () => bitmap,
        makeCanvas: (w, h) => ({
            width: w,
            height: h,
            getContext: () => ({
                fillStyle: '',
                imageSmoothingEnabled: false,
                imageSmoothingQuality: '',
                fillRect() {},
                drawImage() {},
                getImageData: (x, y, gw, gh) => ({ data: new Uint8ClampedArray(gw * gh * 4) }),
            }),
        }),
    };
}

const adapterWithF16 = {
    features: { has: (f) => f === 'shader-f16' },
    info: { vendor: 'apple', architecture: 'metal' },
};

test('init probes the backend and reports it', async () => {
    const { scope, byType } = fakeScope({ adapter: adapterWithF16 });
    const rt = createRuntime(scope);

    await rt.dispatch({ type: IN.INIT });

    const backend = byType(OUT.BACKEND);
    assert.equal(backend.length, 1);
    assert.deepEqual(backend[0], { type: 'backend', provider: 'webgpu', f16: true });

    assert.equal(rt.state.backend.provider, 'webgpu');
    assert.equal(rt.state.initialized, true);

    const progress = byType(OUT.PROGRESS).map((p) => p.pct);
    assert.deepEqual(progress, [5, 100], 'init brackets its work with progress');

    rt.dispose();
});

test('init without WebGPU warns loudly about the slow path', async () => {
    const { scope, byType } = fakeScope({});
    const rt = createRuntime(scope);

    await rt.dispatch({ type: IN.INIT });

    const backend = byType(OUT.BACKEND)[0];
    assert.equal(backend.provider, 'wasm');
    assert.equal(backend.f16, false);

    const warnings = byType(OUT.LOG).filter((m) => m.level === 'warn');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /no WebGPU adapter/);
    assert.match(warnings[0].message, /tens of seconds/);

    rt.dispose();
});

test('every log line is mirrored to the main thread', async () => {
    const { scope, byType } = fakeScope({ adapter: adapterWithF16 });
    const rt = createRuntime(scope);

    rt.log.info('stage', 'hello', { n: 1 });

    const logs = byType(OUT.LOG);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'info');
    assert.equal(logs[0].category, 'stage');
    assert.equal(logs[0].message, 'hello');
    assert.deepEqual(logs[0].data, { n: 1 });
    assert.equal(typeof logs[0].ts, 'number');
    assert.equal(typeof logs[0].seq, 'number');

    rt.dispose();
});

test('ingest without a platform reports an error instead of dying', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope); // no deps.platform

    await rt.dispatch({ type: IN.INGEST, blob: { size: 1000 } });

    const errors = byType(OUT.ERROR);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].stage, 'ingest');
    assert.match(errors[0].message, /no ingest platform/);

    rt.dispose();
});

test('ingest runs stage 1 and records the source and work sizes', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform({ srcW: 4000, srcH: 3000 }) });

    await rt.dispatch({ type: IN.INGEST, blob: { size: 1000 } });

    assert.deepEqual(byType(OUT.ERROR), []);
    const done = byType(OUT.PROGRESS).filter((p) => p.stage === 'ingest').map((p) => p.pct);
    assert.deepEqual(done, [5, 100]);

    assert.equal(rt.state.ingest.w, 2048);
    assert.equal(rt.state.ingest.h, 1536);
    assert.equal(rt.state.ingest.rgba.length, 2048 * 1536 * 4);

    const summary = byType(OUT.LOG).find((m) => m.category === 'ingest');
    assert.match(summary.message, /4000x3000 -> 2048x1536/);

    const perf = byType(OUT.LOG).find((m) => m.category === 'perf');
    assert.equal(perf.data.scope, 'ingest');

    rt.dispose();
});

test('a second ingest discards the previous line maps', async () => {
    const { scope } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    rt.state.lineMaps.flat = { data: new Float32Array(4), w: 2, h: 2 };
    rt.state.selected = 'flat';

    await rt.dispatch({ type: IN.INGEST, blob: { size: 1000 } });

    // The old map is gone and replaced by the fresh flat route output. Small
    // sources are upscaled to FLAT.minLongEdge (1024) before quantising, so
    // 800x600 becomes 1024x768.
    assert.equal(rt.state.selected, null);
    assert.equal(rt.state.lineMaps.flat.w, 1024);
    assert.equal(rt.state.lineMaps.flat.h, 768);

    // NB: assert on scalar properties, never on the whole typed array --
    // failure formatting inspects the value, and a 480k-element Float32Array
    // in an assertion message exhausts the heap.
    assert.ok(rt.state.lineMaps.flat.data instanceof Float32Array);

    rt.dispose();
});

test('render emits progress and an explicitly-stubbed result', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    // Route 'flat' with no cached line map: the stub path. (Photo now attempts
    // Stage 3 and requires an ingest plus a downloaded model.)
    await rt.dispatch({ type: IN.RENDER, route: 'flat', paper: 'a4', density: 0.09, thickness: 6 });

    const progress = byType(OUT.PROGRESS).filter((p) => p.stage === 'render').map((p) => p.pct);
    assert.deepEqual(progress, [0, 100]);

    const result = byType(OUT.RESULT)[0];
    assert.equal(result.route, 'flat');
    assert.equal(result.previewBitmap, null);
    assert.equal(result.meta.stub, true, 'a placeholder must never pass as a real page');
    assert.equal(result.meta.paper, 'a4');
    assert.equal(result.meta.density, 0.09);

    rt.dispose();
});

test('render defaults to the flat route and its ink target', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    await rt.dispatch({ type: IN.RENDER });

    const result = byType(OUT.RESULT)[0];
    assert.equal(result.route, 'flat');
    assert.equal(result.meta.density, 0.04);
    assert.equal(result.meta.thickness, 5);

    rt.dispose();
});

function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

test('download-model reports progress and marks the model ready', async () => {
    const { scope, byType } = fakeScope();
    const row = getSegmenter('ormbg-uint8');
    const zeros = new Uint8Array(row.bytes); // 44 MB, matching the lock

    const rt = createRuntime(scope, {
        fetchImpl: async () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(zeros);
                        controller.close();
                    },
                }),
                { headers: { 'content-length': String(row.bytes) } }
            ),
        // The pin's digest, so verification passes without hashing 44 MB.
        subtle: { digest: async () => hexToBytes(row.sha256).buffer },
    });

    await rt.dispatch({ type: IN.DOWNLOAD_MODEL, id: row.id });

    const statuses = byType(OUT.MODEL_STATUS);
    assert.ok(statuses.length >= 2, 'expected a downloading state and a ready state');
    assert.equal(statuses[0].state, 'downloading');
    assert.equal(statuses.at(-1).state, 'ready');
    assert.equal(statuses.at(-1).id, row.id);

    assert.ok(rt.state.models[row.id], 'the model bytes must be retained');
    assert.equal(rt.state.models[row.id].bytes.length, row.bytes);

    const verified = byType(OUT.LOG).find((m) => /sha256 verified/.test(m.message));
    assert.ok(verified, 'verification should be logged');
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});

test('download-model refuses a wrong-sized model and reports it', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, {
        fetchImpl: async () =>
            new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(10));
                    controller.close();
                },
            })),
    });

    await rt.dispatch({ type: IN.DOWNLOAD_MODEL, id: 'ormbg-uint8' });

    const errors = byType(OUT.ERROR);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /is 10 bytes, expected/);
    assert.equal(
        byType(OUT.MODEL_STATUS).some((m) => m.state === 'ready'),
        false,
        'a partial download must never reach ready'
    );
    assert.equal(rt.state.models['ormbg-uint8'], undefined);

    rt.dispose();
});

test('download-model rejects an unknown id', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope);

    await rt.dispatch({ type: IN.DOWNLOAD_MODEL, id: 'not-a-model' });

    const errors = byType(OUT.ERROR);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /unknown segmenter/);

    rt.dispose();
});

test('diagnostics returns the whole ring buffer as a batch', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope);

    rt.log.info('stage', 'one');
    rt.log.warn('stage', 'two');
    await rt.dispatch({ type: IN.DIAGNOSTICS });

    const batch = byType(OUT.LOG).filter((m) => m.batch === true);
    assert.equal(batch.length, 1);
    assert.deepEqual(batch[0].entries.map((e) => e.message), ['one', 'two']);

    rt.dispose();
});

test('an unknown message type produces a protocol error, not a crash', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope);

    await rt.dispatch({ type: 'launch-missiles' });

    const errors = byType(OUT.ERROR);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].stage, 'protocol');
    assert.match(errors[0].message, /unknown message type/);

    rt.dispose();
});

test('a malformed render is rejected with the offending field', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope);

    await rt.dispatch({ type: IN.RENDER, route: 'vector' });

    assert.equal(byType(OUT.RESULT).length, 0, 'must not render on invalid input');
    const err = byType(OUT.ERROR)[0];
    assert.equal(err.stage, 'protocol');
    assert.match(err.message, /route must be one of/);

    rt.dispose();
});

test('a throwing handler is logged and reported, and the runtime survives', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope); // ingest with no platform throws

    await rt.dispatch({ type: IN.INGEST, blob: { size: 1000 } });
    // The runtime must still work afterwards.
    await rt.dispatch({ type: IN.INIT, });

    assert.ok(byType(OUT.BACKEND).length >= 1, 'runtime still dispatches after a handled failure');
    assert.ok(byType(OUT.ERROR).length >= 1);

    rt.dispose();
});

test('a postMessage that throws does not silence the worker', async () => {
    let calls = 0;
    const scope = {
        navigator: {},
        addEventListener() {},
        removeEventListener() {},
        postMessage() {
            calls++;
            if (calls === 1) throw new Error('clone failed');
        },
    };
    const rt = createRuntime(scope);

    assert.doesNotThrow(() => rt.log.info('stage', 'first'));
    assert.doesNotThrow(() => rt.log.info('stage', 'second'));
    assert.ok(calls >= 2);

    rt.dispose();
});

test('dispose detaches capture and clears the log', async () => {
    const { scope, listeners } = fakeScope();
    const rt = createRuntime(scope);
    assert.equal(listeners.size, 3, 'error, unhandledrejection, messageerror');

    rt.log.info('stage', 'x');
    rt.dispose();

    assert.equal(listeners.size, 0);
    assert.equal(rt.log.size(), 0);
});

test('render rasterises a cached line map through Stage 5', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    // Stand in for Stage 4 / Stage 3, which are not implemented yet.
    const sw = 32;
    const sh = 48;
    const data = new Float32Array(sw * sh).fill(255);
    for (let x = 2; x < sw - 2; x++) data[20 * sw + x] = 0;

    rt.state.lineMaps.flat = { data, w: sw, h: sh };
    await rt.dispatch({ type: IN.RENDER, route: 'flat', density: 0.006, thickness: 5 });

    const result = byType(OUT.RESULT)[0];
    assert.equal(result.meta.stub, false, 'a real line map must not produce a stub');
    assert.equal(result.meta.page.w, 2550);
    assert.equal(result.meta.page.h, 3300);
    assert.equal(result.meta.orientation, 'portrait');
    assert.equal(result.meta.thickness, 5);
    assert.ok(result.meta.coverage > 0, 'ink must survive to the page');
    assert.equal(result.meta.previewPending, true, 'preview bitmap arrives with Stage 6');
    assert.equal(result.previewBitmap, null);

    assert.equal(rt.state.selected, 'flat');
    assert.ok(rt.state.print.finalBinary.length === 2550 * 3300);
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});

test('render without a line map for the route stays an explicit stub', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    // flat has a map, but ask for a route with none cached and no model
    await rt.dispatch({ type: IN.INGEST, blob: { size: 1000 } });
    rt.state.lineMaps.flat = null;
    await rt.dispatch({ type: IN.RENDER, route: 'flat' });

    const result = byType(OUT.RESULT)[0];
    assert.equal(result.meta.stub, true);
    assert.match(result.meta.reason, /no flat line map/);

    rt.dispose();
});

function fakePlatformWithPreview() {
    const base = fakePlatform({ srcW: 800, srcH: 600 });
    const made = [];
    return {
        platform: {
            ...base,
            async createPreviewBitmap({ rgba, w, h }) {
                made.push({ w, h, bytes: rgba.length });
                return { __bitmap: true, w, h };
            },
        },
        made,
    };
}

test('render builds a preview bitmap at the requested size and transfers it', async () => {
    const { scope, byType } = fakeScope();
    const { platform, made } = fakePlatformWithPreview();
    const rt = createRuntime(scope, { platform });

    const sw = 32;
    const sh = 48;
    const data = new Float32Array(sw * sh).fill(255);
    for (let x = 2; x < sw - 2; x++) data[20 * sw + x] = 0;
    rt.state.lineMaps.flat = { data, w: sw, h: sh };

    await rt.dispatch({ type: IN.RENDER, route: 'flat', previewW: 200, previewH: 300 });

    const result = byType(OUT.RESULT)[0];
    assert.equal(result.meta.previewPending, false);
    // The box is 200x300 but the page is 2550x3300, so the preview is fitted to
    // the page aspect inside the box.
    assert.deepEqual(result.meta.preview, { w: 200, h: 259 });
    assert.equal(result.previewBitmap.__bitmap, true);
    assert.equal(made.length, 1);
    assert.equal(made[0].bytes, 200 * 259 * 4);

    rt.dispose();
});

test('a platform without createPreviewBitmap yields previewPending, not an error', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    const sw = 16;
    const sh = 16;
    const data = new Float32Array(sw * sh).fill(255);
    data[8 * sw + 8] = 0;
    rt.state.lineMaps.flat = { data, w: sw, h: sh };

    await rt.dispatch({ type: IN.RENDER, route: 'flat', previewW: 100, previewH: 100 });

    const result = byType(OUT.RESULT)[0];
    assert.equal(result.meta.previewPending, true);
    assert.equal(result.previewBitmap, null);
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});

test('ingest computes the flat line map', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform({ srcW: 400, srcH: 300 }) });

    await rt.dispatch({ type: IN.INGEST, blob: { size: 1000 } });

    const map = rt.state.lineMaps.flat;
    assert.ok(map, 'the flat route must be populated by ingest');
    // 400x300 is upscaled to the 1024 long edge before quantising.
    assert.equal(map.w, 1024);
    assert.equal(map.h, 768);
    assert.ok(map.data instanceof Float32Array);
    assert.equal(map.data.length, 1024 * 768);

    const line = byType(OUT.LOG).find((m) => /flat line map/.test(m.message));
    assert.ok(line, 'the flat route should log its cluster count');

    rt.dispose();
});

test('export refuses when nothing has been rendered', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope);

    await rt.dispatch({ type: IN.EXPORT });

    const errors = byType(OUT.ERROR);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /nothing to export yet/);

    rt.dispose();
});

test('export returns a real PNG after a render', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, { platform: fakePlatform() });

    const sw = 24;
    const sh = 32;
    const data = new Float32Array(sw * sh).fill(255);
    for (let x = 2; x < sw - 2; x++) data[16 * sw + x] = 0;
    rt.state.lineMaps.flat = { data, w: sw, h: sh };

    await rt.dispatch({ type: IN.RENDER, route: 'flat', density: 0.006, thickness: 5 });
    await rt.dispatch({ type: IN.EXPORT });

    const exported = byType(OUT.EXPORT)[0];
    assert.ok(exported, 'an export message should be emitted');
    assert.ok(exported.bytes instanceof Uint8Array);
    assert.deepEqual(
        Array.from(exported.bytes.subarray(0, 8)),
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        'PNG signature'
    );
    assert.equal(exported.width, 2550);
    assert.equal(exported.height, 3300);
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});

test('prepare downloads every photo asset and reports combined progress', async () => {
    const { scope, byType } = fakeScope();
    const { createHash } = await import('node:crypto');
    const payloads = { a: new Uint8Array([1, 2, 3, 4]), b: new Uint8Array([5, 6, 7, 8]) };
    const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

    const rt = createRuntime(scope, {
        photoAssets: () => [
            { id: 'wasm', url: 'https://x/a', bytes: 4, sha256: sha(payloads.a) },
            { id: 'segmenter', url: 'https://x/b', bytes: 4, sha256: sha(payloads.b), modelId: 'm1', row: { id: 'm1' } },
        ],
        fetchImpl: async (url) => {
            const bytes = url.endsWith('/a') ? payloads.a : payloads.b;
            return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(bytes);
                    controller.close();
                },
            }));
        },
        subtle: crypto.subtle,
    });

    await rt.dispatch({ type: IN.PREPARE, route: 'photo' });

    const statuses = byType(OUT.MODEL_STATUS);
    assert.equal(statuses[0].state, 'downloading');
    assert.equal(statuses.at(-1).state, 'ready');
    assert.equal(statuses.at(-1).total, 8, 'total covers every asset, not just the model');
    assert.equal(rt.state.prepared, true);
    assert.equal(rt.state.models.m1.bytes.length, 4);
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});

test('prepare refuses an asset whose hash does not match', async () => {
    const { scope, byType } = fakeScope();
    const rt = createRuntime(scope, {
        photoAssets: () => [
            { id: 'wasm', url: 'https://x/a', bytes: 4, sha256: '0'.repeat(64) },
        ],
        fetchImpl: async () =>
            new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                    controller.close();
                },
            })),
        subtle: crypto.subtle,
    });

    await rt.dispatch({ type: IN.PREPARE, route: 'photo' });

    const errors = byType(OUT.ERROR);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /failed its hash check/);
    assert.equal(byType(OUT.MODEL_STATUS).some((m) => m.state === 'ready'), false);
    assert.equal(rt.state.prepared, undefined);

    rt.dispose();
});

test('init honours forceProvider=wasm even when WebGPU is available', async () => {
    const { scope, byType } = fakeScope({ adapter: adapterWithF16 });
    const rt = createRuntime(scope);

    await rt.dispatch({ type: 'init', forceProvider: 'wasm' });

    const backend = byType(OUT.BACKEND)[0];
    assert.equal(backend.provider, 'wasm');
    assert.equal(rt.state.backend.provider, 'wasm');

    rt.dispose();
});

function fakeCaches(hitUrls) {
    const store = new Map();
    for (const url of hitUrls) store.set(url, new Response(new Uint8Array(1)));
    return {
        async open() {
            return {
                async match(url) {
                    return store.get(url);
                },
                async put(url, res) {
                    store.set(url, res);
                },
            };
        },
    };
}

test('prepare cachedOnly reports ready when every asset is in the cache', async () => {
    const { scope, byType } = fakeScope();
    const assets = [
        { id: 'wasm', url: 'https://x/a', bytes: 4, sha256: 'a'.repeat(64) },
        { id: 'segmenter', url: 'https://x/b', bytes: 4, sha256: 'b'.repeat(64), modelId: 'm1', row: { id: 'm1' } },
    ];
    const rt = createRuntime(scope, {
        photoAssets: () => assets,
        cachesImpl: fakeCaches(['https://x/a', 'https://x/b']),
    });

    let fetched = 0;
    rt.deps = { fetchImpl: async () => { fetched++; throw new Error('should not fetch'); } };

    await rt.dispatch({ type: IN.PREPARE, route: 'photo', cachedOnly: true });

    const status = byType(OUT.MODEL_STATUS).at(-1);
    assert.equal(status.state, 'ready');
    assert.equal(status.total, 8);
    assert.equal(status.loaded, 8);
    assert.equal(fetched, 0, 'cachedOnly must not touch the network');
    assert.equal(rt.state.models.m1, undefined, 'existence check does not load bytes');
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});

test('prepare cachedOnly reports absent when an asset is missing', async () => {
    const { scope, byType } = fakeScope();
    const assets = [
        { id: 'wasm', url: 'https://x/a', bytes: 4, sha256: 'a'.repeat(64) },
        { id: 'segmenter', url: 'https://x/b', bytes: 4, sha256: 'b'.repeat(64), modelId: 'm1', row: { id: 'm1' } },
    ];
    const rt = createRuntime(scope, {
        photoAssets: () => assets,
        cachesImpl: fakeCaches(['https://x/a']), // b missing
    });

    await rt.dispatch({ type: IN.PREPARE, route: 'photo', cachedOnly: true });

    const status = byType(OUT.MODEL_STATUS).at(-1);
    assert.equal(status.state, 'absent');
    assert.equal(rt.state.prepared, undefined);
    assert.deepEqual(byType(OUT.ERROR), []);

    rt.dispose();
});
