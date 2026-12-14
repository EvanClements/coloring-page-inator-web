/**
 * Execution-provider probe (SPEC §7.4 pre-flight, §9.3).
 *
 * `navigator.gpu` existing does not mean an adapter is available: release
 * Firefox on an Intel Mac exposes the property and returns a null adapter, and
 * blocklisted GPUs do the same. Both failures must land on the WASM tier rather
 * than throwing somewhere inside `InferenceSession.create`.
 *
 * DOM-free: the global object is passed in.
 */

/** @typedef {{provider: 'webgpu'|'wasm', f16: boolean, reason?: string, adapter?: object}} Backend */

/**
 * @param {object} scope `self` or `window`
 * @param {{powerPreference?: 'high-performance'|'low-power'}} [options]
 * @returns {Promise<Backend>}
 */
export async function probeBackend(scope, { powerPreference = 'high-performance' } = {}) {
    const gpu = scope?.navigator?.gpu;
    if (!gpu) {
        return { provider: 'wasm', f16: false, reason: 'navigator.gpu is absent' };
    }

    let adapter;
    try {
        adapter = await gpu.requestAdapter({ powerPreference });
    } catch (err) {
        return { provider: 'wasm', f16: false, reason: `requestAdapter threw: ${err?.message ?? err}` };
    }

    if (!adapter) {
        return { provider: 'wasm', f16: false, reason: 'requestAdapter returned null' };
    }

    const f16 = typeof adapter.features?.has === 'function' && adapter.features.has('shader-f16');

    return {
        provider: 'webgpu',
        f16,
        adapter: describeAdapter(adapter),
    };
}

/**
 * Best-effort adapter description for the diagnostics export. Vendor/architecture
 * are only exposed by some browsers, so every field is optional.
 */
export function describeAdapter(adapter) {
    const info = adapter?.info;
    if (!info) return undefined;
    return {
        vendor: info.vendor,
        architecture: info.architecture,
        device: info.device,
        description: info.description,
    };
}

/**
 * Human-readable one-liner for the status line and the log.
 */
export function describeBackend(backend) {
    if (backend.provider === 'webgpu') {
        return `webgpu (shader-f16 ${backend.f16 ? 'available' : 'unavailable'})`;
    }
    return `wasm fallback — ${backend.reason ?? 'no reason given'}`;
}
