/**
 * onnxruntime-web environment configuration (SPEC §9.3).
 *
 * Three things go wrong here, all silently:
 *
 * 1. **Wrong entry point.** The default `onnxruntime-web` bundle has no JSEP,
 *    so requesting the `webgpu` provider just falls through to WASM. The
 *    WebGPU bundle must be imported.
 * 2. **Unresolved wasm.** ORT loads a companion `.mjs`/`.wasm` pair. Because the
 *    `.bundle` build inlines the glue, only the `.wasm` is fetched — but it has
 *    to be told where from. A wrong `wasmPaths` shows up as a mysterious
 *    session-creation failure, not a missing-file error at import time.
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
export function configureOrt(ort, { baseUrl, threads = 1, logLevel = 'warning' } = {}) {
    const env = ort?.env;
    if (!env?.wasm) {
        throw new TypeError('configureOrt requires an onnxruntime-web module with env.wasm');
    }

    if (baseUrl) env.wasm.wasmPaths = baseUrl;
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
