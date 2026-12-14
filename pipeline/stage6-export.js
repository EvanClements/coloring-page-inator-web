/**
 * Stage 6 — preview and PNG export (SPEC §3.6).
 *
 * The PNG writer is hand-rolled on purpose:
 * - `canvas.toBlob` writes no `pHYs` chunk, so the file carries no DPI and a
 *   print dialog has to guess. Page size is the whole product; guessing is not
 *   acceptable.
 * - The `convertToBlob` path on Safari has a history of hanging.
 * - A 1-bit greyscale PNG is ~1 MB at Letter/300 dpi versus ~8.4 MB for RGBA,
 *   which matters when the destination is a phone saving to Files.
 *
 * `CompressionStream('deflate')` produces a zlib-wrapped stream (RFC 1950),
 * which is exactly what an `IDAT` chunk requires. This is available in Workers
 * and in Node, so the encoder is fully unit-tested without a browser.
 *
 * DOM-free.
 */
import { PRINT } from './constants.js';

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/** CRC-32 as specified by PNG (ISO/IEC 15948 Annex D). */
export function crc32(bytes, start = 0, end = bytes.length) {
    let c = 0xffffffff;
    for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
        out.set(p, o);
        o += p.length;
    }
    return out;
}

/** length + type + data + CRC32(type + data). */
function chunk(type, data) {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
    return out;
}

/**
 * Pack 8-bit 0/255 luminance into 1-bit scanlines with filter byte 0.
 *
 * PNG greyscale bit depth 1 means 0 = black, 1 = white, packed most
 * significant bit first, with the final byte of a row padded with ones so that
 * the padding reads as paper rather than as an ink smear.
 */
export function packScanlines1Bit(binary, width, height) {
    const rowBytes = Math.ceil(width / 8);
    const raw = new Uint8Array(height * (1 + rowBytes));
    let o = 0;

    for (let y = 0; y < height; y++) {
        raw[o++] = 0; // filter type: none
        const row = y * width;
        for (let bx = 0; bx < rowBytes; bx++) {
            let byte = 0;
            for (let bit = 0; bit < 8; bit++) {
                const x = bx * 8 + bit;
                const value = x < width && binary[row + x] === 0 ? 0 : 1;
                byte = (byte << 1) | value;
            }
            raw[o++] = byte;
        }
    }
    return raw;
}

async function deflateZlib(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Encode a 1-bit greyscale PNG with a 300 dpi `pHYs` chunk.
 *
 * @param {{binary: Uint8Array, width: number, height: number,
 *          physPxPerMetre?: number}} options
 * @returns {Promise<Uint8Array>}
 */
export async function encodePng1Bit({
    binary,
    width,
    height,
    physPxPerMetre = PRINT.physPxPerMetre,
}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new RangeError(`invalid page size ${width}x${height}`);
    }
    if (binary.length !== width * height) {
        throw new RangeError(`binary length ${binary.length} does not match ${width}x${height}`);
    }

    const ihdr = new Uint8Array(13);
    const iv = new DataView(ihdr.buffer);
    iv.setUint32(0, width);
    iv.setUint32(4, height);
    ihdr[8] = 1; // bit depth
    ihdr[9] = 0; // colour type: greyscale
    ihdr[10] = 0; // compression: deflate
    ihdr[11] = 0; // filter: adaptive
    ihdr[12] = 0; // interlace: none

    const phys = new Uint8Array(9);
    const pv = new DataView(phys.buffer);
    pv.setUint32(0, physPxPerMetre);
    pv.setUint32(4, physPxPerMetre);
    phys[8] = 1; // unit: metre

    const idat = await deflateZlib(packScanlines1Bit(binary, width, height));

    return concat([
        PNG_SIGNATURE,
        chunk('IHDR', ihdr),
        chunk('pHYs', phys),
        chunk('IDAT', idat),
        chunk('IEND', new Uint8Array(0)),
    ]);
}

/**
 * Area-averaged downscale of the finished page for on-screen preview.
 *
 * Area averaging, not point sampling: a sampled preview of 1-bit line art drops
 * whole lines and shows moiré that the exported file does not have, so the
 * preview would not match what prints.
 *
 * Each source pixel is assigned to exactly one destination cell (integer
 * partition), accumulated in two counters, so this is O(source) with no integral
 * image and no extra full-size buffer.
 *
 * @returns {{rgba: Uint8ClampedArray, w: number, h: number}}
 */
export function areaAveragePreview(binary, srcW, srcH, dstW, dstH) {
    if (!(dstW >= 1 && dstH >= 1)) throw new RangeError(`invalid preview size ${dstW}x${dstH}`);

    const cells = dstW * dstH;
    const inkCount = new Uint32Array(cells);
    const pixelCount = new Uint32Array(cells);

    for (let y = 0; y < srcH; y++) {
        const ty = Math.min(dstH - 1, Math.floor((y * dstH) / srcH));
        const row = y * srcW;
        const target = ty * dstW;
        for (let x = 0; x < srcW; x++) {
            const tx = Math.min(dstW - 1, Math.floor((x * dstW) / srcW));
            const cell = target + tx;
            pixelCount[cell]++;
            if (binary[row + x] === 0) inkCount[cell]++;
        }
    }

    const rgba = new Uint8ClampedArray(cells * 4);
    for (let cell = 0; cell < cells; cell++) {
        const pixels = pixelCount[cell];
        const ink = pixels ? inkCount[cell] / pixels : 0;
        const value = Math.round(255 * (1 - ink));
        const o = cell * 4;
        rgba[o] = value;
        rgba[o + 1] = value;
        rgba[o + 2] = value;
        rgba[o + 3] = 255;
    }

    return { rgba, w: dstW, h: dstH };
}

/**
 * Fit the page's aspect ratio inside a requested preview box.
 *
 * The box is the canvas's device-pixel dimensions; the page may be a different
 * shape (a portrait page in a wide box, or the reverse). Returning the box
 * dimensions unchanged would squash the preview out of proportion, so the page
 * aspect is preserved and the result is letterboxed by the canvas instead.
 *
 * Never upscales past the page: a preview larger than the page adds cost for no
 * detail.
 */
export function fitPreviewSize(pageW, pageH, boxW, boxH, maxEdge = 4096) {
    if (!(boxW >= 1 && boxH >= 1)) throw new RangeError(`invalid preview box ${boxW}x${boxH}`);
    const scale = Math.min(1, boxW / pageW, boxH / pageH, maxEdge / Math.max(pageW, pageH));
    return {
        w: Math.max(1, Math.round(pageW * scale)),
        h: Math.max(1, Math.round(pageH * scale)),
    };
}
