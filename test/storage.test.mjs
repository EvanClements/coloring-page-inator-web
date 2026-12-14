import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    requestPersistence,
    storageEstimate,
    formatBytes,
    describeStorage,
} from '../pipeline/storage.js';

test('requestPersistence is false without a StorageManager', async () => {
    assert.equal(await requestPersistence(undefined), false);
    assert.equal(await requestPersistence({}), false);
});

test('requestPersistence short-circuits when already persisted', async () => {
    let asked = false;
    const storage = {
        persisted: async () => true,
        persist: async () => {
            asked = true;
            return true;
        },
    };
    assert.equal(await requestPersistence(storage), true);
    assert.equal(asked, false, 'must not re-request an existing grant');
});

test('requestPersistence reports the outcome, including refusal', async () => {
    const granted = { persist: async () => true };
    assert.equal(await requestPersistence(granted), true);

    const refused = { persist: async () => false };
    assert.equal(await requestPersistence(refused), false);
});

test('requestPersistence swallows a throwing manager', async () => {
    const storage = {
        persist: async () => {
            throw new Error('permission prompt unavailable');
        },
    };
    assert.equal(await requestPersistence(storage), false);
});

test('storageEstimate degrades when unavailable or broken', async () => {
    assert.deepEqual(await storageEstimate(undefined), { usage: null, quota: null, available: false });
    assert.deepEqual(await storageEstimate({}), { usage: null, quota: null, available: false });

    const broken = {
        estimate: async () => {
            throw new Error('nope');
        },
    };
    assert.deepEqual(await storageEstimate(broken), { usage: null, quota: null, available: false });
});

test('storageEstimate returns finite numbers only', async () => {
    const good = { estimate: async () => ({ usage: 12_000_000, quota: 2_000_000_000 }) };
    assert.deepEqual(await storageEstimate(good), {
        usage: 12_000_000,
        quota: 2_000_000_000,
        available: true,
    });

    const partial = { estimate: async () => ({ quota: 1000 }) };
    const out = await storageEstimate(partial);
    assert.equal(out.usage, null);
    assert.equal(out.quota, 1000);
});

test('formatBytes is readable at every scale', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1024), '1.0 kB');
    assert.equal(formatBytes(1536), '1.5 kB');
    assert.equal(formatBytes(44_315_205), '42 MB');
    assert.equal(formatBytes(2 * 1024 ** 3), '2.0 GB');
    assert.equal(formatBytes(-1), '—');
    assert.equal(formatBytes(NaN), '—');
});

test('describeStorage assembles the download-progress line', () => {
    const estimate = { usage: 10_000_000, quota: 1_000_000_000, available: true };

    assert.equal(
        describeStorage(estimate, { loaded: 4_400_000, total: 44_315_205 }),
        '4.2 MB of 42 MB · 944 MB free'
    );
    assert.equal(describeStorage(null, { loaded: 10, total: 100 }), '10 B of 100 B');
    assert.equal(describeStorage(estimate), '944 MB free');
    assert.equal(describeStorage(null), '');
    assert.equal(
        describeStorage({ available: false, usage: null, quota: null }, { loaded: 1, total: 2 }),
        '1 B of 2 B'
    );
});
