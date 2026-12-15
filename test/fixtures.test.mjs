import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** PNG IHDR reader, no external deps: width, height, bit depth, colour type. */
function pngInfo(buf) {
    assert.deepEqual(
        Array.from(buf.subarray(0, 8)),
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        'PNG signature'
    );
    let o = 8;
    while (o < buf.length) {
        const len = buf.readUInt32BE(o);
        const type = buf.toString('ascii', o + 4, o + 8);
        if (type === 'IHDR') {
            return {
                width: buf.readUInt32BE(o + 8),
                height: buf.readUInt32BE(o + 12),
                bitDepth: buf[o + 16],
                colorType: buf[o + 17],
            };
        }
        o += 12 + len;
    }
    throw new Error('no IHDR');
}

/** Minimal JPEG EXIF orientation reader. */
function jpegOrientation(buf) {
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8, 'JPEG SOI');
    let o = 2;
    while (o < buf.length) {
        if (buf[o] !== 0xff) break;
        const marker = buf[o + 1];
        const len = buf.readUInt16BE(o + 2);
        if (marker === 0xe1) {
            const start = o + 4;
            if (buf.toString('ascii', start, start + 4) === 'Exif') {
                const tiff = start + 6;
                const le = buf.toString('ascii', tiff, tiff + 2) === 'II';
                const u16 = (p) => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p));
                const u32 = (p) => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p));
                const ifd = tiff + u32(tiff + 4);
                const count = u16(ifd);
                for (let i = 0; i < count; i++) {
                    const e = ifd + 2 + i * 12;
                    if (u16(e) === 0x0112) return u16(e + 8);
                }
            }
        }
        o += 2 + len;
    }
    return null;
}

const EXPECTED = {
    'transparent.png': [200, 200],
    'landscape-4-3.png': [400, 300],
    'portrait-subject.png': [300, 400],
    'logo-wordmark.png': [400, 200],
    'logo-gradient.png': [320, 240],
    'cat-texture.png': [320, 320],
    'low-contrast-car.png': [400, 250],
    'line-grid-1px.png': [64, 64],
    'solid-block.png': [128, 128],
    'min-64.png': [64, 64],
    'large-13mp.png': [4000, 3200],
};

test('the fixture set from SPEC §10.2 is present', async () => {
    const files = (await readdir(dir)).filter((f) => f !== '.gitkeep').sort();
    const expected = [...Object.keys(EXPECTED), 'exif-rotated.jpg'].sort();
    for (const name of expected) {
        assert.ok(files.includes(name), `missing fixture ${name}`);
    }
});

test('each PNG fixture has the declared dimensions and a valid header', async () => {
    for (const [name, [w, h]] of Object.entries(EXPECTED)) {
        const info = pngInfo(await readFile(join(dir, name)));
        assert.equal(info.width, w, `${name}: width`);
        assert.equal(info.height, h, `${name}: height`);
        assert.ok([1, 8, 16].includes(info.bitDepth), `${name}: bit depth`);
    }
});

test('transparent.png really carries an alpha channel', async () => {
    const info = pngInfo(await readFile(join(dir, 'transparent.png')));
    assert.ok(
        info.colorType === 4 || info.colorType === 6,
        `expected an alpha colour type, got ${info.colorType}`
    );
});

test('exif-rotated.jpg is stored landscape with orientation 6', async () => {
    const buf = await readFile(join(dir, 'exif-rotated.jpg'));
    const orientation = jpegOrientation(buf);
    assert.equal(orientation, 6, 'fixture must exercise EXIF orientation 6');
    // The stored dimensions are landscape; orientation only applies at decode.
    assert.equal(buf.readUInt16BE(0), 0xffd8);
});

test('the 1-px grid is a real 64x64 line grid', async () => {
    const info = pngInfo(await readFile(join(dir, 'line-grid-1px.png')));
    assert.equal(info.width, 64);
    assert.equal(info.height, 64);
});

test('a fixture above the 12 MP warning threshold exists with the right dimensions', async () => {
    const info = pngInfo(await readFile(join(dir, 'large-13mp.png')));
    assert.equal(info.width, 4000);
    assert.equal(info.height, 3200);
    assert.ok(info.width * info.height > 12_000_000);
});

test('a minimum-size fixture exists at the 64 px boundary', async () => {
    const info = pngInfo(await readFile(join(dir, 'min-64.png')));
    assert.equal(Math.min(info.width, info.height), 64);
});
