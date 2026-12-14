import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const isHex = (value, len) =>
    typeof value === 'string' && value.length === len && /^[0-9a-f]+$/.test(value);

const isSemver = (value) => typeof value === 'string' && /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(value);

async function readLock(name) {
    return JSON.parse(await readFile(join(ROOT, name), 'utf8'));
}

/**
 * These are lint tests, not integration tests: they catch a transposed digit or
 * a truncated hash before it reaches a deploy, where the only signal is a
 * failed vendoring run on a CI runner.
 */

test('models.lock.json pins every artifact unambiguously', async () => {
    const lock = await readLock('models.lock.json');
    assert.equal(lock.$schema_version, 1);

    const models = Object.entries(lock.models ?? {});
    assert.ok(models.length > 0, 'at least one model must be pinned');

    const dests = new Set();
    for (const [id, m] of models) {
        assert.equal(m.registry_id, id, `${id}: registry_id must match its key`);
        assert.match(m.repo, /^[\w.-]+\/[\w.-]+$/, `${id}: repo must be owner/name`);
        assert.ok(isHex(m.revision, 40), `${id}: revision must be a 40-char commit SHA, not a branch`);
        assert.ok(m.file.length > 0, `${id}: file is required`);
        assert.match(m.dest, /\.onnx$/, `${id}: dest must be an .onnx path`);
        assert.ok(Number.isInteger(m.bytes) && m.bytes > 0, `${id}: bytes must be a positive integer`);
        assert.ok(isHex(m.sha256, 64), `${id}: sha256 must be 64 lowercase hex chars`);
        assert.ok(m.license?.length > 0, `${id}: license is required (SPEC §4)`);

        assert.ok(!dests.has(m.dest), `${id}: duplicate dest ${m.dest}`);
        dests.add(m.dest);
    }
});

test('models.lock.json ships a permissive licence and no GPL-family model', async () => {
    const lock = await readLock('models.lock.json');
    const forbidden = /^(a?gpl)/i;
    for (const [id, m] of Object.entries(lock.models ?? {})) {
        assert.ok(
            !forbidden.test(m.license ?? ''),
            `${id}: ${m.license} is not permissive (SPEC §1.5, §4.1)`
        );
    }
});

test('deps.lock.json pins a version and a complete url template', async () => {
    const lock = await readLock('deps.lock.json');
    assert.equal(lock.$schema_version, 1);
    assert.ok(isSemver(lock.version), `deps version must be an exact semver, got ${lock.version}`);
    assert.match(lock.url_template, /\{version\}/, 'url_template must interpolate {version}');
    assert.match(lock.url_template, /\{path\}/, 'url_template must interpolate {path}');
    assert.ok(!/@latest|@\^|@~/.test(lock.url_template), 'url_template must not float');
});

test('deps.lock.json describes each file with a real hash and size', async () => {
    const lock = await readLock('deps.lock.json');
    const files = lock.files ?? [];
    assert.ok(files.length > 0, 'at least one runtime file must be pinned');

    const dests = new Set();
    for (const f of files) {
        assert.ok(f.path.length > 0, 'path is required');
        assert.ok(f.dest.length > 0, 'dest is required');
        assert.ok(Number.isInteger(f.bytes) && f.bytes > 0, `${f.path}: bytes must be a positive integer`);
        assert.ok(isHex(f.sha256, 64), `${f.path}: sha256 must be 64 lowercase hex chars`);
        assert.ok(!dests.has(f.dest), `duplicate dest ${f.dest}`);
        dests.add(f.dest);
    }
});

test('the WebGPU bundle build is the one pinned, not the bare entry point', async () => {
    const lock = await readLock('deps.lock.json');
    const names = (lock.files ?? []).map((f) => f.path);

    // SPEC §9.3: the default bundle has no JSEP, so requesting the webgpu EP
    // silently degrades to WASM. The `.bundle` build additionally inlines the
    // emscripten glue, avoiding ORT's dynamic import() of a sibling .mjs.
    assert.ok(
        names.some((n) => /ort\.webgpu\.bundle\.min\.mjs$/.test(n)),
        'must vendor the webgpu .bundle entry point'
    );
    assert.ok(
        !names.some((n) => /^ort\.(min|all)\.m?js$/.test(n)),
        'must not vendor a non-WebGPU entry point'
    );
    // The WebGPU bundle loads the asyncify pair, not jsep; see ort-env.js.
    assert.ok(
        names.some((n) => /ort-wasm-simd-threaded\.asyncify\.wasm$/.test(n)),
        'must vendor the asyncify wasm the webgpu bundle loads'
    );
    assert.ok(
        names.some((n) => /ort-wasm-simd-threaded\.asyncify\.mjs$/.test(n)),
        'must vendor the dynamic-imported asyncify glue'
    );
});

test('deps.lock.json pins the wasm build that the webgpu bundle actually loads', async () => {
    const lock = await readLock('deps.lock.json');
    const { ORT_WASM_FILE, ORT_GLUE_FILE } = await import('../pipeline/ort-env.js');
    const names = (lock.files ?? []).map((f) => f.path);

    // ORT 1.31's ort.webgpu.bundle.min.mjs loads the asyncify pair and
    // dynamically imports the .mjs glue. Pinning jsep.wasm instead produced
    // "no available backend found" with nothing pointing at the cause.
    assert.ok(names.includes(ORT_WASM_FILE), `must pin ${ORT_WASM_FILE}`);
    assert.ok(names.includes(ORT_GLUE_FILE), `must pin ${ORT_GLUE_FILE}`);
    assert.ok(!names.some((n) => /jsep\.wasm$/.test(n)), 'the jsep build is not what the webgpu bundle loads');
});

test('ORT wasm pin constants agree with deps.lock.json', async () => {
    const lock = await readLock('deps.lock.json');
    const { ORT_WASM_FILE, ORT_WASM_BYTES, ORT_WASM_SHA256, ORT_GLUE_FILE } = await import('../pipeline/ort-env.js');

    const wasm = (lock.files ?? []).find((f) => f.path === ORT_WASM_FILE);
    const glue = (lock.files ?? []).find((f) => f.path === ORT_GLUE_FILE);
    assert.ok(wasm, 'ort-env must name the wasm that deps.lock pins');
    assert.ok(glue, 'ort-env must name the glue that deps.lock pins');
    assert.equal(ORT_WASM_BYTES, wasm.bytes);
    assert.equal(ORT_WASM_SHA256, wasm.sha256);
});
