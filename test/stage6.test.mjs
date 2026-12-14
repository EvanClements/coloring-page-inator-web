import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    crc32,
    packScanlines1Bit,
    encodePng1Bit,
    areaAveragePreview,
    fitPreviewSize,
} from '../pipeline/stage6-export.js';
import { PRINT } from '../pipeline/constants.js';

/** Minimal PNG chunk walker so tests assert the real bytes, not a mock. */
function parsePng(bytes) {
    const signature = Array.from(bytes.subarray(0, 8));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    let o = 8;
    const chunks = [];
    while (o < bytes.length) {
        const length = view.getUint32(o);
        const type = String.fromCharCode(...bytes.subarray(o + 4, o + 8));
        const data = bytes.subarray(o + 8, o + 8 + length);
        const crc = view.getUint32(o + 8 + length);
        chunks.push({ type, data, crc, crcOffset: o + 4, crcEnd: o + 8 + length });
        o += 12 + length;
    }
    return { signature, chunks };
}

async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ------------------------------------------------------------------ crc32

test('crc32 matches the standard check value', () => {
    // The canonical CRC-32 check value for "123456789".
    const data = new TextEncoder().encode('123456789');
    assert.equal(crc32(data), 0xcbf43926);
});

test('crc32 of an empty buffer is zero', () => {
    assert.equal(crc32(new Uint8Array(0)), 0);
});

test('crc32 honours its start/end window', () => {
    const data = new TextEncoder().encode('xx123456789yy');
    assert.equal(crc32(data, 2, 11), 0xcbf43926);
});

// --------------------------------------------------------------- bit packing

test('scanlines use filter 0 and pack MSB-first with white padding', () => {
    // 3 px wide, 1 tall: ink, paper, paper -> 0 1 1 | pad 1 1 1 1 1 = 0b01111111
    const raw = packScanlines1Bit(new Uint8Array([0, 255, 255]), 3, 1);
    assert.equal(raw.length, 1 + 1, 'one filter byte plus one packed byte');
    assert.equal(raw[0], 0, 'filter type must be none');
    assert.equal(raw[1], 0b01111111);
});

test('all-ink and all-paper rows pack to the expected extremes', () => {
    const ink = packScanlines1Bit(new Uint8Array(8).fill(0), 8, 1);
    assert.equal(ink[1], 0x00);

    const paper = packScanlines1Bit(new Uint8Array(8).fill(255), 8, 1);
    assert.equal(paper[1], 0xff);
});

test('a row is padded per row, not across the whole image', () => {
    // 9 px wide => 2 bytes per row; 2 rows.
    const binary = new Uint8Array(18).fill(255);
    binary[0] = 0; // first pixel of row 0 only
    const raw = packScanlines1Bit(binary, 9, 2);

    assert.equal(raw.length, 2 * (1 + 2));
    assert.equal(raw[0], 0, 'row 0 filter');
    assert.equal(raw[1], 0b01111111, 'row 0 first byte: ink then paper');
    assert.equal(raw[2], 0xff, 'row 0 second byte: paper + padding');
    assert.equal(raw[3], 0, 'row 1 filter');
    assert.equal(raw[4], 0xff, 'row 1 is untouched');
});

// ---------------------------------------------------------------------- png

test('encodePng1Bit emits a valid, self-describing PNG', async () => {
    const width = 10;
    const height = 4;
    const binary = new Uint8Array(width * height).fill(255);
    for (let x = 0; x < width; x++) binary[2 * width + x] = 0; // one full ink row

    const png = await encodePng1Bit({ binary, width, height });
    const { signature, chunks } = parsePng(png);

    assert.deepEqual(signature, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.deepEqual(chunks.map((c) => c.type), ['IHDR', 'pHYs', 'IDAT', 'IEND']);
    assert.equal(chunks.at(-1).data.length, 0, 'IEND is empty');

    for (const c of chunks) {
        const crcInput = png.subarray(c.crcOffset, c.crcEnd);
        assert.equal(crc32(crcInput), c.crc, `${c.type} CRC`);
    }
});

test('IHDR declares 1-bit greyscale, non-interlaced', async () => {
    const png = await encodePng1Bit({
        binary: new Uint8Array(8 * 8).fill(255),
        width: 8,
        height: 8,
    });
    const ihdr = parsePng(png).chunks[0].data;
    const view = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);

    assert.equal(view.getUint32(0), 8, 'width');
    assert.equal(view.getUint32(4), 8, 'height');
    assert.equal(ihdr[8], 1, 'bit depth');
    assert.equal(ihdr[9], 0, 'colour type: greyscale');
    assert.equal(ihdr[10], 0, 'compression');
    assert.equal(ihdr[11], 0, 'filter method');
    assert.equal(ihdr[12], 0, 'interlace');
});

test('pHYs declares 300 dpi in metres', async () => {
    const png = await encodePng1Bit({
        binary: new Uint8Array(8 * 8).fill(255),
        width: 8,
        height: 8,
    });
    const phys = parsePng(png).chunks.find((c) => c.type === 'pHYs').data;
    const view = new DataView(phys.buffer, phys.byteOffset, phys.byteLength);

    assert.equal(view.getUint32(0), 11811, 'x pixels per unit');
    assert.equal(view.getUint32(4), 11811, 'y pixels per unit');
    assert.equal(phys[8], 1, 'unit is the metre, not an unknown unit');
    assert.equal(PRINT.physPxPerMetre, 11811);
});

test('IDAT inflates back to the exact scanlines that went in', async () => {
    const width = 13;
    const height = 5;
    const binary = new Uint8Array(width * height);
    for (let i = 0; i < binary.length; i++) binary[i] = i % 3 === 0 ? 0 : 255;

    const png = await encodePng1Bit({ binary, width, height });
    const idat = parsePng(png).chunks.find((c) => c.type === 'IDAT').data;
    const inflated = await inflate(idat);

    assert.deepEqual(Array.from(inflated), Array.from(packScanlines1Bit(binary, width, height)));
    assert.equal(inflated.length, height * (1 + Math.ceil(width / 8)));
});

test('a full Letter page encodes to a plausible size', async () => {
    // Mostly paper with a black frame, i.e. what a real page looks like.
    const width = PRINT.paper.letter.w;
    const height = PRINT.paper.letter.h;
    const binary = new Uint8Array(width * height).fill(255);
    for (let y = 200; y < height - 200; y++) {
        binary[y * width + 200] = 0;
        binary[y * width + width - 201] = 0;
    }

    const png = await encodePng1Bit({ binary, width, height });

    // 1-bit is width*height/8 = ~1.05 MB uncompressed; deflate should beat it.
    const uncompressed = (width * height) / 8;
    assert.ok(png.length < uncompressed, `png ${png.length} vs raw ${uncompressed}`);
    assert.ok(png.length < 4 * 1024 * 1024, `png unexpectedly large: ${png.length}`);
});

test('encodePng1Bit rejects inconsistent arguments', async () => {
    await assert.rejects(
        () => encodePng1Bit({ binary: new Uint8Array(3), width: 2, height: 2 }),
        /does not match/
    );
    await assert.rejects(
        () => encodePng1Bit({ binary: new Uint8Array(4), width: 2.5, height: 2 }),
        /invalid page size/
    );
    await assert.rejects(
        () => encodePng1Bit({ binary: new Uint8Array(0), width: 0, height: 0 }),
        /invalid page size/
    );
});

// ------------------------------------------------------------------ preview

test('area averaging produces grey where a cell is part ink', () => {
    // 2x1 source -> 1x1 target: one ink, one paper => 50% => mid grey.
    const binary = new Uint8Array([0, 255]);
    const shot = areaAveragePreview(binary, 2, 1, 1, 1);
    assert.equal(shot.rgba[0], 128);
    assert.equal(shot.rgba[3], 255, 'alpha is opaque');
});

test('area averaging hits the extremes when a cell is uniform', () => {
    const allInk = areaAveragePreview(new Uint8Array(16).fill(0), 4, 4, 2, 2);
    assert.deepEqual(Array.from(allInk.rgba.slice(0, 4)), [0, 0, 0, 255]);

    const allPaper = areaAveragePreview(new Uint8Array(16).fill(255), 4, 4, 2, 2);
    assert.deepEqual(Array.from(allPaper.rgba.slice(0, 4)), [255, 255, 255, 255]);
});

test('area averaging downscales a Letter page to a phone-sized preview', () => {
    const w = 2550;
    const h = 3300;
    const binary = new Uint8Array(w * h).fill(255);
    for (let y = 100; y < h - 100; y++) binary[y * w + 100] = 0; // a vertical rule

    const shot = areaAveragePreview(binary, w, h, 1290, 1670);
    assert.equal(shot.w, 1290);
    assert.equal(shot.h, 1670);
    assert.equal(shot.rgba.length, 1290 * 1670 * 4);

    // The rule must survive as a darker column rather than vanish. Use the
    // same integer partition the implementation uses, so this asserts the real
    // mapping instead of an approximate one.
    const col = Math.floor((100 * 1290) / w);
    let dark = 0;
    for (let y = 0; y < shot.h; y++) {
        if (shot.rgba[(y * shot.w + col) * 4] < 200) dark++;
    }
    assert.ok(dark > shot.h * 0.5, `the vertical rule should be visible, saw ${dark} dark rows`);
});

test('area averaging rejects a degenerate preview size', () => {
    assert.throws(() => areaAveragePreview(new Uint8Array(4), 2, 2, 0, 1), /invalid preview size/);
});

test('fitPreviewSize preserves the page aspect inside the requested box', () => {
    // A portrait page in a square box: the height binds, and the result keeps
    // the page's 2550:3300 ratio rather than becoming square.
    const square = fitPreviewSize(2550, 3300, 1000, 1000);
    assert.equal(square.w, Math.round(2550 * (1000 / 3300)));
    assert.equal(square.h, 1000);
    assert.ok(Math.abs(square.w / square.h - 2550 / 3300) < 0.01);

    // A landscape page in a portrait box: width binds.
    const wide = fitPreviewSize(3300, 2550, 400, 1000);
    assert.equal(wide.w, 400);
    assert.equal(wide.h, Math.round(2550 * (400 / 3300)));

    // A box larger than the page must not upscale.
    const capped = fitPreviewSize(800, 600, 5000, 5000);
    assert.deepEqual(capped, { w: 800, h: 600 });

    // The hard cap still applies for very large pages.
    const limited = fitPreviewSize(10000, 10000, 20000, 20000, 4096);
    assert.deepEqual(limited, { w: 4096, h: 4096 });

    assert.throws(() => fitPreviewSize(100, 100, 0, 100), /invalid preview box/);
});
