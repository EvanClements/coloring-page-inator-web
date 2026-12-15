import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkDrift, formatReport } from '../scripts/check-model-updates.mjs';

const lock = {
    models: {
        'ormbg-uint8': {
            repo: 'onnx-community/ormbg-ONNX',
            revision: '034e2d884afbab897e10e78fc5bb566b29533fd6',
        },
    },
};

test('checkDrift reports no drift when upstream main matches the pin', async () => {
    const results = await checkDrift(lock, {
        fetchImpl: async () => ({
            ok: true,
            json: async () => ({ sha: '034e2d884afbab897e10e78fc5bb566b29533fd6' }),
        }),
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].drifted, false);
    assert.match(formatReport(results), /ok\s+ormbg-uint8/);
});

test('checkDrift flags drift and never modifies the lock', async () => {
    const before = JSON.stringify(lock);
    const results = await checkDrift(lock, {
        fetchImpl: async () => ({ ok: true, json: async () => ({ sha: 'deadbeef'.repeat(5) }) }),
    });
    assert.equal(results[0].drifted, true);
    assert.equal(results[0].pinned, lock.models['ormbg-uint8'].revision);
    assert.equal(JSON.stringify(lock), before, 'the lock must not be mutated');
    assert.match(formatReport(results), /DRIFT\s+ormbg-uint8/);
});

test('checkDrift reports fetch failures without throwing', async () => {
    const results = await checkDrift(lock, {
        fetchImpl: async () => {
            throw new Error('offline');
        },
    });
    assert.equal(results[0].drifted, false);
    assert.match(results[0].error, /offline/);
    assert.match(formatReport(results), /ERROR\s+ormbg-uint8/);
});

test('checkDrift handles an HTTP error status', async () => {
    const results = await checkDrift(lock, {
        fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(results[0].drifted, false);
    assert.match(results[0].error, /HTTP 503/);
});
