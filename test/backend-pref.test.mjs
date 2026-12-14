import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    loadPreference,
    savePreference,
    markWebgpuAttempt,
    clearWebgpuAttempt,
    hadWebgpuCrash,
    resolveForceProvider,
    DEFAULT_PREFERENCE,
    PREF_KEY,
    ATTEMPT_KEY,
} from '../pipeline/backend-pref.js';

function memStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        _map: map,
    };
}

test('the default preference is wasm, not auto', () => {
    // WebGPU terminated the tab on the reference device; a slower first run is
    // better than a crash.
    assert.equal(DEFAULT_PREFERENCE, 'wasm');
    assert.equal(loadPreference(memStorage()), 'wasm');
    assert.equal(loadPreference(undefined), 'wasm');
});

test('a stored preference round-trips and rejects nonsense', () => {
    const storage = memStorage();
    savePreference(storage, 'webgpu');
    assert.equal(loadPreference(storage), 'webgpu');
    savePreference(storage, 'wasm');
    assert.equal(loadPreference(storage), 'wasm');
    savePreference(storage, 'auto');
    assert.equal(loadPreference(storage), 'auto');
    assert.throws(() => savePreference(storage, 'gpu'), /unknown backend preference/);
});

test('a corrupt or throwing storage falls back to the default', () => {
    const corrupt = memStorage();
    corrupt.setItem(PREF_KEY, 'nonsense');
    assert.equal(loadPreference(corrupt), 'wasm');

    const throwing = {
        getItem() { throw new Error('blocked'); },
        setItem() { throw new Error('blocked'); },
        removeItem() { throw new Error('blocked'); },
    };
    assert.equal(loadPreference(throwing), 'wasm');
    assert.doesNotThrow(() => savePreference(throwing, 'wasm'));
});

test('an un-cleared attempt marker reports a crash exactly once', () => {
    const storage = memStorage();
    assert.equal(hadWebgpuCrash(storage), false);

    markWebgpuAttempt(storage, 123);
    assert.equal(storage.getItem(ATTEMPT_KEY), '123');

    assert.equal(hadWebgpuCrash(storage), true, 'the marker means the last session died');
    assert.equal(hadWebgpuCrash(storage), false, 'and it is consumed');
    assert.equal(storage.getItem(ATTEMPT_KEY), null);
});

test('a cleared attempt is not a crash', () => {
    const storage = memStorage();
    markWebgpuAttempt(storage);
    clearWebgpuAttempt(storage);
    assert.equal(hadWebgpuCrash(storage), false);
});

test('resolveForceProvider maps preference to the worker field', () => {
    assert.equal(resolveForceProvider('wasm'), 'wasm');
    assert.equal(resolveForceProvider('webgpu'), 'webgpu');
    assert.equal(resolveForceProvider('auto'), null);
});
