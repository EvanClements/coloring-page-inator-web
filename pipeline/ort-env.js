/**
 * onnxruntime-web environment configuration (SPEC §9.3).
 *
 * Three things go wrong here, all silently:
 *
 * 1. **Wrong entry point.** The default `onnxruntime-web` bundle has no JSEP,
 *    so requesting the `webgpu` provider just falls through to WASM. The
 *    WebGPU bundle must be imported.
 * 2. **Wrong wasm build.** ORT 1.31's `ort.webgpu.bundle.min.mjs` loads
 *    `ort-wasm-simd-threaded.asyncify.wasm` and dynamically imports the
 *    companion `ort-wasm-simd-threaded.asyncify.mjs` glue. It does **not** use
 *    the `jsep` build, and the `.bundle` does **not** inline the glue (its
 *    only dynamic `import()` is the glue loader). Vendoring the wrong wasm
 *    produces "no available backend found" with nothing pointing at the real
 *    cause. Both forms are therefore passed as an object, not a bare prefix.
 * 3. **Threads.** Multi-threaded WASM needs `crossOriginIsolated` (COOP/COEP).
 *    GitHub Pages cannot send those headers, so threads must be pinned to 1 or
 *    ORT will try to spawn workers that cannot start.
 *
 * DOM-free: the ORT module is passed in.
 */

/**
 * @param {object} ort the imported onnxruntime-web module
 * @param {{baseUrl?: string, threads?: number, logLevel?: string}} [options]
 * @returns {{wasmPaths: string|undefined, threads: number}}
 */
export const ORT_WASM_FILE = 'ort-wasm-simd-threaded.asyncify.wasm';
export const ORT_GLUE_FILE = 'ort-wasm-simd-threaded.asyncify.mjs';
// Mirrored from deps.lock.json; test/locks.test.mjs asserts they agree.
export const ORT_WASM_BYTES = 28747738;
export const ORT_WASM_SHA256 = 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec';

export function configureOrt(
    ort,
    { baseUrl, threads = 1, logLevel = 'warning', wasmFile = ORT_WASM_FILE, glueFile = ORT_GLUE_FILE } = {}
) {
    const env = ort?.env;
    if (!env?.wasm) {
        throw new TypeError('configureOrt requires an onnxruntime-web module with env.wasm');
    }

    if (baseUrl) {
        const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
        // Object form: ORT reads `wasmPaths.wasm` and `wasmPaths.mjs`
        // separately. A bare string prefix works for the wasm but leaves the
        // glue import to be resolved some other way.
        env.wasm.wasmPaths = { wasm: `${base}${wasmFile}`, mjs: `${base}${glueFile}` };
    }
    env.wasm.numThreads = threads;
    env.wasm.simd = true;
    if (env.logLevel !== undefined) env.logLevel = logLevel;

    return { wasmPaths: env.wasm.wasmPaths, threads };
}

/**
 * Provider order for a probed backend. Always ends in `wasm`: the WebGPU EP
 * covers a subset of operators, and ORT falls back per node rather than
 * failing, so the CPU provider must be present as the safety net.
 *
 * @param {{provider: 'webgpu'|'wasm'}|null} backend
 * @returns {string[]}
 */
export function providerList(backend) {
    return backend?.provider === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'];
}

/**
 * Anything worth logging about the loaded runtime. Every field is optional;
 * ORT's `env.versions` shape has changed across releases.
 */
export function describeOrt(ort) {
    const versions = ort?.env?.versions ?? {};
    const web = versions.web ?? versions.webgpu ?? null;
    return web ? `onnxruntime-web ${web}` : 'onnxruntime-web (version unknown)';
}
