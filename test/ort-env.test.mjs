import { test } from 'node:test';
import assert from 'node:assert/strict';

import { configureOrt, providerList, describeOrt } from '../pipeline/ort-env.js';

function fakeOrt() {
    const env = { wasm: { wasmPaths: undefined, numThreads: 0, simd: false }, logLevel: 'verbose' };
    return { env, __isOrt: true };
}

test('configureOrt points ORT at the vendored asyncify wasm + glue', () => {
    const ort = fakeOrt();
    const out = configureOrt(ort, { baseUrl: 'https://example.test/vendor/ort/' });

    assert.deepEqual(ort.env.wasm.wasmPaths, {
        wasm: 'https://example.test/vendor/ort/ort-wasm-simd-threaded.asyncify.wasm',
        mjs: 'https://example.test/vendor/ort/ort-wasm-simd-threaded.asyncify.mjs',
    });
    assert.equal(ort.env.wasm.numThreads, 1, 'threads must be pinned without COOP/COEP');
    assert.equal(ort.env.wasm.simd, true);
    assert.equal(ort.env.logLevel, 'warning');
    assert.equal(out.threads, 1);
    assert.equal(out.wasmPaths.wasm.endsWith('asyncify.wasm'), true);
    assert.equal(out.wasmPaths.mjs.endsWith('asyncify.mjs'), true);
});

test('configureOrt refuses a module that is not onnxruntime-web', () => {
    assert.throws(() => configureOrt(null), /requires an onnxruntime-web module/);
    assert.throws(() => configureOrt({}), /requires an onnxruntime-web module/);
    assert.throws(() => configureOrt({ env: {} }), /requires an onnxruntime-web module/);
});

test('providerList always ends in wasm', () => {
    // The WebGPU EP covers a subset of operators and falls back per node, so the
    // CPU provider has to be present or a node without a GPU kernel just fails.
    assert.deepEqual(providerList({ provider: 'webgpu' }), ['webgpu', 'wasm']);
    assert.deepEqual(providerList({ provider: 'wasm' }), ['wasm']);
    assert.deepEqual(providerList(null), ['wasm']);
    assert.equal(providerList({ provider: 'webgpu' }).at(-1), 'wasm');
});

test('describeOrt tolerates missing version metadata', () => {
    assert.match(describeOrt({}), /unknown/);
    assert.match(describeOrt(undefined), /unknown/);
    assert.match(describeOrt({ env: { versions: { web: '1.31.1' } } }), /onnxruntime-web 1\.31\.1/);
});
