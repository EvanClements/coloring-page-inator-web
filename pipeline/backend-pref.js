/**
 * Backend preference and crash-loop protection.
 *
 * Measured on the reference device (iPhone 13 Pro Max, iOS 27.0.1, Safari,
 * WebGPU + shader-f16 present): the WebGPU execution provider terminates the
 * tab during a photo render; the WASM provider completes it. A tab kill is
 * uncatchable in-page, so the only durable response is to remember it across
 * sessions.
 *
 * Three pieces:
 *
 * 1. A persisted preference (`wasm` default, `webgpu` opt-in).
 * 2. A marker written *before* a WebGPU-backed render and cleared *after* it
 *    succeeds. Finding the marker at boot means the previous session died
 *    during that render.
 * 3. `resolveForceProvider` translating preference into the worker's
 *    `forceProvider` field.
 *
 * DOM-free: the Storage object is passed in.
 */

export const PREF_KEY = 'cpi-backend-v1';
export const ATTEMPT_KEY = 'cpi-webgpu-attempt';

export const PREFERENCES = Object.freeze(['auto', 'wasm', 'webgpu']);

/**
 * The default is `wasm`, not `auto`: WebGPU was observed to kill the tab on the
 * reference device, and a first-run crash is far worse than a slower first run.
 * `?ep=webgpu` opts in explicitly.
 */
export const DEFAULT_PREFERENCE = 'wasm';

function safeGet(storage, key) {
    try {
        return storage?.getItem ? storage.getItem(key) : null;
    } catch {
        return null;
    }
}

function safeSet(storage, key, value) {
    try {
        if (!storage?.setItem) return false;
        if (value === null) storage.removeItem(key);
        else storage.setItem(key, value);
        return true;
    } catch {
        return false;
    }
}

/** @returns {'auto'|'wasm'|'webgpu'} */
export function loadPreference(storage) {
    const raw = safeGet(storage, PREF_KEY);
    return PREFERENCES.includes(raw) ? raw : DEFAULT_PREFERENCE;
}

export function savePreference(storage, preference) {
    if (!PREFERENCES.includes(preference)) {
        throw new RangeError(`unknown backend preference '${preference}'`);
    }
    return safeSet(storage, PREF_KEY, preference);
}

/** Record that a WebGPU render is about to start. */
export function markWebgpuAttempt(storage, now = Date.now()) {
    return safeSet(storage, ATTEMPT_KEY, String(now));
}

/** Called after a WebGPU render succeeds, so a crash is distinguishable. */
export function clearWebgpuAttempt(storage) {
    return safeSet(storage, ATTEMPT_KEY, null);
}

/**
 * True when the previous session left an un-cleared WebGPU attempt marker —
 * i.e. it died during a WebGPU render. Consumes the marker.
 */
export function hadWebgpuCrash(storage) {
    const raw = safeGet(storage, ATTEMPT_KEY);
    if (raw === null) return false;
    safeSet(storage, ATTEMPT_KEY, null);
    return true;
}

/**
 * Translate a preference into the worker's `forceProvider` field.
 * `null` means "let the probe decide" (only reachable via `auto`).
 */
export function resolveForceProvider(preference) {
    if (preference === 'wasm') return 'wasm';
    if (preference === 'webgpu') return 'webgpu';
    return null;
}
