import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ICONS = join(ROOT, 'icons');

async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parsePng(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let o = 8;
    const chunks = [];
    while (o < bytes.length) {
        const length = view.getUint32(o);
        const type = String.fromCharCode(...bytes.subarray(o + 4, o + 8));
        chunks.push({ type, data: bytes.subarray(o + 8, o + 8 + length) });
        o += 12 + length;
    }
    return chunks;
}

/**
 * Icons are committed binaries rather than deploy-time output, because deflate
 * is implementation-dependent: identical pixel data compresses to different
 * bytes on a different zlib build. So byte-reproducibility cannot be asserted.
 * What *can* be asserted is that each committed file is a decodable PNG whose
 * geometry matches its filename.
 */
test('committed icons are valid 1-bit PNGs with the expected geometry', async () => {
    const files = (await readdir(ICONS)).filter((f) => f.endsWith('.png')).sort();
    assert.ok(files.length >= 3, `expected at least three icons, found ${files.length}`);

    const expected = {
        'apple-touch-icon.png': 180,
        'icon-192.png': 192,
        'icon-512.png': 512,
    };

    for (const name of files) {
        const bytes = await readFile(join(ICONS, name));
        assert.deepEqual(
            Array.from(bytes.subarray(0, 8)),
            [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
            `${name}: PNG signature`
        );

        const chunks = parsePng(bytes);
        assert.deepEqual(chunks.map((c) => c.type), ['IHDR', 'pHYs', 'IDAT', 'IEND'], `${name}: chunk order`);

        const ihdr = chunks[0].data;
        const iv = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);
        const width = iv.getUint32(0);
        const height = iv.getUint32(4);
        assert.equal(width, height, `${name}: must be square`);
        assert.equal(ihdr[8], 1, `${name}: bit depth`);
        assert.equal(ihdr[9], 0, `${name}: greyscale, no alpha`);

        if (expected[name] !== undefined) {
            assert.equal(width, expected[name], `${name}: size must match its filename`);
        }

        const inflated = await inflate(chunks.find((c) => c.type === 'IDAT').data);
        assert.equal(
            inflated.length,
            height * (1 + Math.ceil(width / 8)),
            `${name}: scanline payload length`
        );

        // Every row must start with filter 0.
        const rowBytes = 1 + Math.ceil(width / 8);
        for (let y = 0; y < height; y++) {
            assert.equal(inflated[y * rowBytes], 0, `${name}: row ${y} filter type`);
        }
    }
});
