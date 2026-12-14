import { test } from 'node:test';
import assert from 'node:assert/strict';

import { probeBackend, describeAdapter, describeBackend } from '../pipeline/backend.js';

function scopeWith(gpu) {
    return { navigator: gpu === undefined ? {} : { gpu } };
}

function adapterWith(features, info) {
    return {
        features: { has: (name) => features.includes(name) },
        info,
    };
}

test('absent navigator.gpu falls back to wasm with a reason', async () => {
    const backend = await probeBackend(scopeWith(undefined));
    assert.equal(backend.provider, 'wasm');
    assert.equal(backend.f16, false);
    assert.match(backend.reason, /navigator\.gpu is absent/);
});

test('a null adapter is a fallback, not a crash', async () => {
    // Release Firefox on an Intel Mac and blocklisted GPUs both do this.
    const gpu = { requestAdapter: async () => null };
    const backend = await probeBackend(scopeWith(gpu));
    assert.equal(backend.provider, 'wasm');
    assert.match(backend.reason, /returned null/);
});

test('a throwing requestAdapter is a fallback, not a crash', async () => {
    const gpu = {
        requestAdapter: async () => {
            throw new Error('device lost during init');
        },
    };
    const backend = await probeBackend(scopeWith(gpu));
    assert.equal(backend.provider, 'wasm');
    assert.match(backend.reason, /requestAdapter threw: device lost/);
});

test('adapter with shader-f16 reports webgpu and f16', async () => {
    const gpu = {
        requestAdapter: async () => adapterWith(['shader-f16', 'depth-clip-control'], {
            vendor: 'apple',
            architecture: 'metal',
        }),
    };
    const backend = await probeBackend(scopeWith(gpu));
    assert.equal(backend.provider, 'webgpu');
    assert.equal(backend.f16, true);
    assert.equal(backend.adapter.vendor, 'apple');
    assert.equal(backend.adapter.architecture, 'metal');
});

test('adapter without shader-f16 reports webgpu and f16 false', async () => {
    const gpu = { requestAdapter: async () => adapterWith(['depth-clip-control']) };
    const backend = await probeBackend(scopeWith(gpu));
    assert.equal(backend.provider, 'webgpu');
    assert.equal(backend.f16, false);
});

test('an adapter exposing no features API does not throw', async () => {
    const gpu = { requestAdapter: async () => ({}) };
    const backend = await probeBackend(scopeWith(gpu));
    assert.equal(backend.provider, 'webgpu');
    assert.equal(backend.f16, false);
});

test('powerPreference is passed through to requestAdapter', async () => {
    let seen;
    const gpu = {
        requestAdapter: async (opts) => {
            seen = opts;
            return adapterWith([]);
        },
    };
    await probeBackend(scopeWith(gpu), { powerPreference: 'low-power' });
    assert.deepEqual(seen, { powerPreference: 'low-power' });
});

test('describeAdapter is optional-chained end to end', () => {
    assert.equal(describeAdapter({}), undefined);
    assert.equal(describeAdapter({ info: undefined }), undefined);
    assert.deepEqual(describeAdapter({ info: { vendor: 'nvidia' } }), {
        vendor: 'nvidia',
        architecture: undefined,
        device: undefined,
        description: undefined,
    });
});

test('describeBackend reads as a status line', () => {
    assert.equal(describeBackend({ provider: 'webgpu', f16: true }), 'webgpu (shader-f16 available)');
    assert.equal(describeBackend({ provider: 'webgpu', f16: false }), 'webgpu (shader-f16 unavailable)');
    assert.equal(
        describeBackend({ provider: 'wasm', f16: false, reason: 'no adapter' }),
        'wasm fallback — no adapter'
    );
    assert.match(describeBackend({ provider: 'wasm', f16: false }), /no reason given/);
});
