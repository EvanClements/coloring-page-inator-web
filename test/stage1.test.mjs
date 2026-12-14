import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    computeTargetSize,
    validateInput,
    ingestBlob,
    IngestError,
    INGEST_ERROR_CODES,
} from '../pipeline/stage1-ingest.js';
import { INGEST } from '../pipeline/constants.js';

/** Platform double that records the order of every canvas operation. */
function fakePlatform({ srcW = 100, srcH = 80, decodeError, imageDataError } = {}) {
    const calls = [];
    const bitmap = {
        width: srcW,
        height: srcH,
        closed: false,
        close() {
            this.closed = true;
            calls.push(['close']);
        },
    };

    const platform = {
        async decode(blob) {
            calls.push(['decode', blob?.size]);
            if (decodeError) throw decodeError;
            return bitmap;
        },
        makeCanvas(w, h) {
            calls.push(['makeCanvas', w, h]);
            const ctx = {
                fillStyle: '',
                imageSmoothingEnabled: false,
                imageSmoothingQuality: '',
                fillRect(...args) {
                    calls.push(['fillRect', ...args]);
                },
                drawImage(...args) {
                    calls.push(['drawImage', args[0], ...args.slice(1)]);
                },
                getImageData(x, y, gw, gh) {
                    calls.push(['getImageData', x, y, gw, gh]);
                    if (imageDataError) throw imageDataError;
                    return { data: new Uint8ClampedArray(gw * gh * 4).fill(7) };
                },
            };
            return { width: w, height: h, getContext: () => ctx };
        },
    };

    return { platform, bitmap, calls };
}

test('computeTargetSize never upscales and preserves aspect', () => {
    assert.deepEqual(computeTargetSize(4000, 3000, 2048), {
        w: 2048,
        h: 1536,
        scale: 2048 / 4000,
    });
    assert.deepEqual(computeTargetSize(3000, 4000, 2048), {
        w: 1536,
        h: 2048,
        scale: 2048 / 4000,
    });
    // A 4032x3024 iPhone photo is 12.19 MP and lands on exactly 2048x1536.
    assert.deepEqual(computeTargetSize(4032, 3024, 2048), {
        w: 2048,
        h: 1536,
        scale: 2048 / 4032,
    });

    const small = computeTargetSize(100, 80, 2048);
    assert.deepEqual(small, { w: 100, h: 80, scale: 1 }, 'must not upscale a small image');

    const square = computeTargetSize(2048, 2048, 2048);
    assert.deepEqual(square, { w: 2048, h: 2048, scale: 1 });

    // Extreme aspect ratios must not collapse a dimension to zero.
    const pano = computeTargetSize(10000, 10, 2048);
    assert.ok(pano.w >= 1 && pano.h >= 1);
    assert.equal(pano.w, 2048);
});

test('computeTargetSize rejects unusable dimensions', () => {
    assert.throws(() => computeTargetSize(0, 100), IngestError);
    assert.throws(() => computeTargetSize(100, 0), IngestError);
    assert.throws(() => computeTargetSize(NaN, 100), /finite and positive/);
    assert.throws(() => computeTargetSize(-5, 100), /finite and positive/);
});

test('validateInput rejects oversized blobs before any decode', () => {
    assert.throws(
        () => validateInput({ bytes: INGEST.maxBlobBytes + 1 }),
        (err) => err instanceof IngestError && err.code === INGEST_ERROR_CODES.TOO_LARGE
    );
    assert.throws(() => validateInput({ bytes: 0 }), /must be positive/);
    assert.doesNotThrow(() => validateInput({ bytes: 1000 }));
});

test('validateInput rejects images below the short-edge floor', () => {
    assert.throws(
        () => validateInput({ bytes: 1000, width: 500, height: 63 }),
        (err) => err instanceof IngestError && err.code === INGEST_ERROR_CODES.TOO_SMALL
    );
    assert.doesNotThrow(() => validateInput({ bytes: 1000, width: 500, height: 64 }));
});

test('an iPhone photo over 12 MP warns rather than being rejected', () => {
    // 4032x3024 = 12,192,768 px, i.e. above INGEST.maxInputPixels. Treating the
    // cap as a rejection would refuse every iPhone photo, which is why SPEC
    // §3.1 says "still decode, then downscale".
    const { warnings } = validateInput({ bytes: 3_000_000, width: 4032, height: 3024 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /12\.2 MP exceeds 12 MP/);
});

test('a normal-sized image produces no warnings', () => {
    assert.deepEqual(validateInput({ bytes: 1000, width: 1920, height: 1080 }), { warnings: [] });
});

test('ingestBlob composites onto white before drawing', async () => {
    const { platform, bitmap, calls } = fakePlatform({ srcW: 4000, srcH: 3000 });
    const result = await ingestBlob({ size: 1000 }, platform);

    const kinds = calls.map((c) => c[0]);
    assert.deepEqual(kinds, [
        'decode',
        'makeCanvas',
        'fillRect', // white background first
        'drawImage',
        'getImageData',
        'close',
    ]);

    const fill = calls.find((c) => c[0] === 'fillRect');
    assert.equal(fill[3], 2048, 'white fill covers the target width');
    assert.equal(fill[4], 1536, 'white fill covers the target height');

    const draw = calls.find((c) => c[0] === 'drawImage');
    assert.equal(draw[1], bitmap, 'draws the decoded bitmap');
    assert.deepEqual(draw.slice(2), [0, 0, 2048, 1536], 'drawn at the target size, not resizeWidth');

    assert.equal(bitmap.closed, true, 'source bitmap must be closed');
    assert.equal(result.srcW, 4000);
    assert.equal(result.srcH, 3000);
    assert.equal(result.w, 2048);
    assert.equal(result.h, 1536);
    assert.equal(result.rgba.length, 2048 * 1536 * 4);
});

test('ingestBlob never decodes a blob over the size limit', async () => {
    const { platform, calls } = fakePlatform();
    await assert.rejects(
        ingestBlob({ size: INGEST.maxBlobBytes + 1 }, platform),
        (err) => err.code === INGEST_ERROR_CODES.TOO_LARGE
    );
    assert.deepEqual(calls, [], 'decode must not be attempted');
});

test('ingestBlob reports a decode failure as a typed error', async () => {
    const { platform } = fakePlatform({ decodeError: new Error('unsupported HEIC variant') });
    await assert.rejects(
        ingestBlob({ size: 1000 }, platform),
        (err) =>
            err instanceof IngestError &&
            err.code === INGEST_ERROR_CODES.DECODE_FAILED &&
            /unsupported HEIC variant/.test(err.message)
    );
});

test('ingestBlob closes the bitmap even when getImageData throws', async () => {
    const { platform, bitmap } = fakePlatform({ imageDataError: new Error('canvas tainted') });
    await assert.rejects(ingestBlob({ size: 1000 }, platform), /canvas tainted/);
    assert.equal(bitmap.closed, true, 'bitmap must be released on the failure path too');
});

test('ingestBlob requires a platform', async () => {
    await assert.rejects(
        ingestBlob({ size: 1000 }, {}),
        (err) => err.code === INGEST_ERROR_CODES.NO_PLATFORM
    );
});

test('ingestBlob rejects an undersized image after decode', async () => {
    const { platform, bitmap } = fakePlatform({ srcW: 40, srcH: 30 });
    await assert.rejects(
        ingestBlob({ size: 1000 }, platform),
        (err) => err.code === INGEST_ERROR_CODES.TOO_SMALL
    );
    assert.equal(bitmap.closed, true);
});

test('ingestBlob forwards size warnings to the logger', async () => {
    const { platform } = fakePlatform({ srcW: 4032, srcH: 3024 });
    const warned = [];
    const result = await ingestBlob({ size: 1000 }, platform, {
        logger: { warn: (category, message) => warned.push([category, message]) },
    });

    assert.equal(warned.length, 1);
    assert.equal(warned[0][0], 'ingest');
    assert.match(warned[0][1], /12\.2 MP/);
    assert.equal(result.warnings.length, 1);
});

test('ingestBlob keeps a small image at its native size', async () => {
    const { platform, calls } = fakePlatform({ srcW: 300, srcH: 200 });
    const result = await ingestBlob({ size: 1000 }, platform);
    const draw = calls.find((c) => c[0] === 'drawImage');
    assert.deepEqual(draw.slice(2), [0, 0, 300, 200]);
    assert.equal(result.scale, 1);
});
