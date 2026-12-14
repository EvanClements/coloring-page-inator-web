/**
 * Stage 1 — ingest, flatten alpha, downscale (SPEC §3.1).
 *
 * The browser APIs live behind `platform` so the logic is testable in Node:
 *
 *   platform.decode(blob)      -> { width, height, close() }
 *   platform.makeCanvas(w, h)  -> { width, height, getContext('2d') }
 *
 * Two behaviours here are load-bearing and easy to lose in a refactor:
 *
 * 1. Orientation is applied unconditionally. Phone photos are stored landscape
 *    with an EXIF tag; miss it and every third image arrives rotated.
 * 2. Downscaling happens by *drawing*, never via `resizeWidth`/`resizeHeight`.
 *    Safari's support for decode-time resize is inconsistent, and the browser
 *    may decode full-size internally regardless of what it promises.
 *
 * DOM-free.
 */
import { INGEST } from './constants.js';

export const INGEST_ERROR_CODES = Object.freeze({
    TOO_LARGE: 'too-large',
    TOO_SMALL: 'too-small',
    BAD_DIMENSIONS: 'bad-dimensions',
    DECODE_FAILED: 'decode-failed',
    NO_PLATFORM: 'no-platform',
});

export class IngestError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'IngestError';
        this.code = code;
    }
}

/**
 * Target dimensions for a long edge of `maxEdge`. Never upscales.
 *
 * A landscape 4032x3024 with maxEdge 2048 becomes 2048x1536; a 100x80 stays
 * 100x80. Dimensions are floored at 1 — a 3000x1 panorama is still an image.
 *
 * @returns {{w: number, h: number, scale: number}}
 */
export function computeTargetSize(srcW, srcH, maxEdge = INGEST.maxEdge) {
    if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW < 1 || srcH < 1) {
        throw new IngestError(
            INGEST_ERROR_CODES.BAD_DIMENSIONS,
            `source dimensions must be finite and positive, got ${srcW}x${srcH}`
        );
    }
    const longEdge = Math.max(srcW, srcH);
    const scale = longEdge <= maxEdge ? 1 : maxEdge / longEdge;
    return {
        w: Math.max(1, Math.round(srcW * scale)),
        h: Math.max(1, Math.round(srcH * scale)),
        scale,
    };
}

/**
 * Cheap checks that must happen before a decode is attempted.
 *
 * @returns {{warnings: string[]}}
 * @throws {IngestError}
 */
export function validateInput({ bytes, width, height }, limits = INGEST) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        throw new IngestError(INGEST_ERROR_CODES.BAD_DIMENSIONS, `blob size must be positive, got ${bytes}`);
    }
    if (bytes > limits.maxBlobBytes) {
        throw new IngestError(
            INGEST_ERROR_CODES.TOO_LARGE,
            `file is ${(bytes / 1e6).toFixed(1)} MB, over the ${(limits.maxBlobBytes / 1e6).toFixed(0)} MB limit`
        );
    }

    const warnings = [];
    if (width !== undefined || height !== undefined) {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
            throw new IngestError(
                INGEST_ERROR_CODES.BAD_DIMENSIONS,
                `decoded dimensions are unusable: ${width}x${height}`
            );
        }
        if (Math.min(width, height) < limits.minInputEdge) {
            throw new IngestError(
                INGEST_ERROR_CODES.TOO_SMALL,
                `image is ${width}x${height}; the short edge must be at least ${limits.minInputEdge} px`
            );
        }
        if (width * height > limits.maxInputPixels) {
            warnings.push(
                `${(width * height / 1e6).toFixed(1)} MP exceeds ${(limits.maxInputPixels / 1e6).toFixed(0)} MP; ` +
                    `downscaling to ${limits.maxEdge} px long edge`
            );
        }
    }

    return { warnings };
}

/**
 * @param {object} blob Blob-like with `size`
 * @param {{decode: Function, makeCanvas: Function}} platform
 * @param {{limits?: object, logger?: object}} [options]
 * @returns {Promise<{rgba: Uint8ClampedArray, srcW: number, srcH: number,
 *                    w: number, h: number, scale: number, warnings: string[]}>}
 */
export async function ingestBlob(blob, platform, { limits = INGEST, logger } = {}) {
    if (!platform?.decode || !platform?.makeCanvas) {
        throw new IngestError(INGEST_ERROR_CODES.NO_PLATFORM, 'platform.decode and platform.makeCanvas are required');
    }

    // Blob-size rejection happens before decode, so a hostile file never
    // reaches the image decoder.
    validateInput({ bytes: blob?.size }, limits);

    let bitmap;
    try {
        bitmap = await platform.decode(blob);
    } catch (err) {
        throw new IngestError(
            INGEST_ERROR_CODES.DECODE_FAILED,
            `could not decode image: ${err?.message ?? err}`
        );
    }

    try {
        const srcW = bitmap?.width;
        const srcH = bitmap?.height;
        const { warnings } = validateInput({ bytes: blob.size, width: srcW, height: srcH }, limits);
        for (const w of warnings) logger?.warn?.('ingest', w);

        const { w, h, scale } = computeTargetSize(srcW, srcH, limits.maxEdge);

        const canvas = platform.makeCanvas(w, h);
        const ctx = canvas.getContext('2d');

        // White fill first: transparent PNG pixels must become paper, not black.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
        if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, w, h);

        const imageData = ctx.getImageData(0, 0, w, h);

        // Release the source bitmap immediately; it can be many times the
        // size of the canvas we just produced.
        return {
            rgba: imageData.data,
            srcW,
            srcH,
            w,
            h,
            scale,
            warnings,
        };
    } finally {
        bitmap?.close?.();
    }
}
