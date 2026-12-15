import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    IN,
    OUT,
    PAPERS,
    ROUTES,
    ProtocolError,
    validateInbound,
    defaultsFor,
} from '../pipeline/protocol.js';
import { PRINT } from '../pipeline/constants.js';

test('protocol vocabulary matches the spec', () => {
    assert.deepEqual(Object.values(IN).sort(), [
        'compare',
        'diagnostics',
        'download-model',
        'export',
        'ingest',
        'init',
        'prepare',
        'render',
    ]);
    assert.deepEqual(Object.values(OUT).sort(), [
        'backend',
        'error',
        'export',
        'log',
        'model-status',
        'progress',
        'result',
    ]);
    assert.deepEqual([...ROUTES], ['flat', 'photo']);
    assert.deepEqual([...PAPERS], ['letter', 'a4']);
});

test('init and diagnostics normalise to a bare type', () => {
    assert.deepEqual(validateInbound({ type: 'init' }), { type: 'init' });
    assert.deepEqual(validateInbound({ type: 'diagnostics', junk: 1 }), { type: 'diagnostics' });
});

test('ingest requires a Blob-like with a positive size', () => {
    assert.throws(() => validateInbound({ type: 'ingest' }), ProtocolError);
    assert.throws(() => validateInbound({ type: 'ingest', blob: null }), /blob is required/);
    assert.throws(() => validateInbound({ type: 'ingest', blob: { size: 0 } }), /positive size/);
    assert.throws(() => validateInbound({ type: 'ingest', blob: { size: NaN } }), /positive size/);

    const blob = { size: 1234 };
    assert.deepEqual(validateInbound({ type: 'ingest', blob }), { type: 'ingest', blob });
});

test('render fills in route-dependent defaults', () => {
    const flat = validateInbound({ type: 'render' });
    assert.equal(flat.route, 'flat');
    assert.equal(flat.paper, 'letter');
    assert.equal(flat.orientation, 'auto');
    assert.equal(flat.density, PRINT.inkTarget.flat);
    assert.equal(flat.thickness, PRINT.lineWidthPx);

    const photo = validateInbound({ type: 'render', route: 'photo' });
    assert.equal(photo.density, PRINT.inkTarget.photo);
    assert.equal(photo.thickness, PRINT.photoLineWidthPx);
    assert.equal(flat.mask, false, 'masking is off by default');
});

test('render accepts a boolean mask flag and defaults it off', () => {
    assert.equal(validateInbound({ type: 'render' }).mask, false);
    assert.equal(validateInbound({ type: 'render', route: 'photo' }).mask, false);
    assert.equal(validateInbound({ type: 'render', route: 'photo', mask: true }).mask, true);
    assert.throws(() => validateInbound({ type: 'render', mask: 'yes' }), /mask must be a boolean/);
});

test('render honours explicit values and rejects out-of-range ones', () => {
    const explicit = validateInbound({
        type: 'render',
        route: 'photo',
        paper: 'a4',
        orientation: 'landscape',
        density: 0.11,
        thickness: 7,
    });
    assert.equal(explicit.paper, 'a4');
    assert.equal(explicit.orientation, 'landscape');
    assert.equal(explicit.density, 0.11);
    assert.equal(explicit.thickness, 7);

    assert.throws(() => validateInbound({ type: 'render', route: 'vector' }), /route must be one of/);
    assert.throws(() => validateInbound({ type: 'render', paper: 'legal' }), /paper must be one of/);
    assert.throws(() => validateInbound({ type: 'render', orientation: 'sideways' }), /orientation must be one of/);
    assert.throws(() => validateInbound({ type: 'render', density: 0.9 }), /density must be <=/);
    assert.throws(() => validateInbound({ type: 'render', density: 0 }), /density must be >=/);
    assert.throws(() => validateInbound({ type: 'render', density: Infinity }), /finite number/);
    assert.throws(() => validateInbound({ type: 'render', thickness: 99 }), /thickness must be <=/);
});

test('download-model requires a non-empty id', () => {
    assert.throws(() => validateInbound({ type: 'download-model' }), /non-empty string/);
    assert.throws(() => validateInbound({ type: 'download-model', id: '' }), /non-empty string/);
    assert.deepEqual(validateInbound({ type: 'download-model', id: 'ormbg-uint8' }), {
        type: 'download-model',
        id: 'ormbg-uint8',
    });
});

test('compare requires at least one model id and copies the array', () => {
    assert.throws(() => validateInbound({ type: 'compare' }), /non-empty array/);
    assert.throws(() => validateInbound({ type: 'compare', models: [] }), /non-empty array/);
    assert.throws(() => validateInbound({ type: 'compare', models: [''] }), /non-empty id strings/);

    const models = ['ormbg-uint8', 'birefnet-lite-fp16'];
    const out = validateInbound({ type: 'compare', models });
    assert.deepEqual(out.models, models);
    assert.notEqual(out.models, models, 'must not alias the caller array');
});

test('malformed envelopes are rejected with a typed error', () => {
    assert.throws(() => validateInbound(undefined), /must be an object/);
    assert.throws(() => validateInbound('init'), /must be an object/);
    assert.throws(() => validateInbound({}), /type must be a string/);
    assert.throws(() => validateInbound({ type: 'nope' }), /unknown message type/);

    try {
        validateInbound({ type: 'nope' });
    } catch (err) {
        assert.ok(err instanceof ProtocolError);
        assert.equal(err.type, 'nope');
        assert.equal(err.field, 'type');
        assert.equal(err.name, 'ProtocolError');
    }
});

test('defaultsFor mirrors the print constants', () => {
    assert.deepEqual(defaultsFor('flat'), {
        density: PRINT.inkTarget.flat,
        thickness: PRINT.lineWidthPx,
    });
    assert.deepEqual(defaultsFor('photo'), {
        density: PRINT.inkTarget.photo,
        thickness: PRINT.photoLineWidthPx,
    });
});

test('render accepts an optional preview size, but only as a pair', () => {
    const both = validateInbound({ type: 'render', previewW: 1290, previewH: 1670 });
    assert.equal(both.previewW, 1290);
    assert.equal(both.previewH, 1670);

    const neither = validateInbound({ type: 'render' });
    assert.equal(neither.previewW, undefined);
    assert.equal(neither.previewH, undefined);

    assert.throws(
        () => validateInbound({ type: 'render', previewW: 800 }),
        /must be supplied together/
    );
    assert.throws(
        () => validateInbound({ type: 'render', previewW: 800.5, previewH: 600 }),
        /must be an integer/
    );
    assert.throws(
        () => validateInbound({ type: 'render', previewW: 0, previewH: 600 }),
        /previewW must be >= 1/
    );
});

test('export is a recognised, payload-free message', () => {
    assert.deepEqual(validateInbound({ type: 'export' }), { type: 'export' });
    assert.ok(Object.values(OUT).includes('export'), 'the reply type must exist too');
});

test('prepare is photo-only and defaults to it', () => {
    assert.deepEqual(validateInbound({ type: 'prepare' }), {
        type: 'prepare',
        route: 'photo',
        cachedOnly: false,
    });
    assert.deepEqual(validateInbound({ type: 'prepare', route: 'photo' }), {
        type: 'prepare',
        route: 'photo',
        cachedOnly: false,
    });
    assert.throws(() => validateInbound({ type: 'prepare', route: 'flat' }), /route must be one of photo/);
});

test('init accepts an optional forceProvider escape hatch', () => {
    assert.deepEqual(validateInbound({ type: 'init', forceProvider: 'wasm' }), {
        type: 'init',
        forceProvider: 'wasm',
    });
    assert.deepEqual(validateInbound({ type: 'init', forceProvider: 'webgpu' }), {
        type: 'init',
        forceProvider: 'webgpu',
    });
    assert.throws(() => validateInbound({ type: 'init', forceProvider: 'cpu' }), /forceProvider must be one of/);
});

test('prepare accepts a cachedOnly flag and rejects a non-boolean one', () => {
    assert.deepEqual(validateInbound({ type: 'prepare', route: 'photo', cachedOnly: true }), {
        type: 'prepare',
        route: 'photo',
        cachedOnly: true,
    });
    assert.deepEqual(validateInbound({ type: 'prepare' }), {
        type: 'prepare',
        route: 'photo',
        cachedOnly: false,
    });
    assert.throws(
        () => validateInbound({ type: 'prepare', cachedOnly: 'yes' }),
        /cachedOnly must be a boolean/
    );
});
