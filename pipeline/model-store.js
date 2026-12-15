/**
 * Model delivery: get the segmenter's bytes into memory, once, and cache them.
 *
 * Three constraints from SPEC §5 / §6 shape this:
 *
 * - The bytes are **self-hosted** (`/vendor/models/...`), same-origin, so the
 *   service worker can cache them and there is no third-party dependency.
 * - A fetch is **streamed for progress**: the file is 44 MB and a progress bar
 *   that only moves at the end is indistinguishable from a hang.
 * - Persistence matters more than speed. An installed iOS PWA gets its own
 *   storage container and WebKit evicts script-writable storage under pressure,
 *   so a successful fetch is written to the Cache API before it is handed back.
 *
 * The `fetch` implementation and the cache are injected, so this is testable
 * against a fake Response stream and a fake Cache.
 *
 * DOM-free.
 */

export const MODEL_ERROR_CODES = Object.freeze({
    NOT_FOUND: 'not-found',
    NETWORK: 'network',
    EMPTY: 'empty',
});

export class ModelError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ModelError';
        this.code = code;
    }
}

/**
 * Read a Response body while reporting byte progress.
 *
 * Falls back to `arrayBuffer()` where streaming is unavailable — some
 * environments expose a Response without a readable body. Progress is a nicety;
 * the bytes are not.
 */
async function readWithProgress(response, onProgress) {
    const total = Number(response.headers?.get?.('content-length')) || null;

    if (!response.body || typeof response.body.getReader !== 'function') {
        const buf = new Uint8Array(await response.arrayBuffer());
        onProgress?.(buf.length, total ?? buf.length);
        return buf;
    }

    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        onProgress?.(loaded, total);
    }

    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    onProgress?.(loaded, total ?? loaded);
    return out;
}

/**
 * Load model bytes, using the cache when possible.
 *
 * @param {string} url same-origin URL of the staged model
 * @param {{fetchImpl?: Function, cache?: {match: Function, put: Function},
 *          onProgress?: (loaded: number, total: number|null) => void}} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function loadModelBytes(url, options = {}) {
    const { fetchImpl = globalThis.fetch, cache, onProgress } = options;

    if (typeof fetchImpl !== 'function') {
        throw new ModelError(MODEL_ERROR_CODES.NETWORK, 'no fetch implementation available');
    }

    if (cache && typeof cache.match === 'function') {
        try {
            const hit = await cache.match(url);
            if (hit) {
                const bytes = new Uint8Array(await hit.arrayBuffer());
                if (bytes.length > 0) {
                    onProgress?.(bytes.length, bytes.length);
                    return bytes;
                }
            }
        } catch {
            // A broken cache must not block a fetch.
        }
    }

    let response;
    try {
        response = await fetchImpl(url);
    } catch (err) {
        throw new ModelError(
            MODEL_ERROR_CODES.NETWORK,
            `could not fetch ${url}: ${err?.message ?? err}`
        );
    }

    if (!response.ok) {
        throw new ModelError(
            response.status === 404 ? MODEL_ERROR_CODES.NOT_FOUND : MODEL_ERROR_CODES.NETWORK,
            response.status === 404
                ? `model not found at ${url} — has it been vendored?`
                : `HTTP ${response.status} fetching ${url}`
        );
    }

    const bytes = await readWithProgress(response, onProgress);
    if (bytes.length === 0) {
        throw new ModelError(MODEL_ERROR_CODES.EMPTY, `empty response for ${url}`);
    }

    if (cache && typeof cache.put === 'function') {
        try {
            // Re-wrap so the cache gets a fresh body: the first one was consumed
            // by the streaming read.
            await cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
        } catch {
            // Failing to cache is not failing to load.
        }
    }

    return bytes;
}

/**
 * Open the named cache, or return a null cache where the Cache API is absent.
 * `caches` is passed in so this stays testable.
 */
export async function openModelCache(cachesImpl, name = 'cpi-models-v1') {
    if (!cachesImpl || typeof cachesImpl.open !== 'function') return null;
    try {
        return await cachesImpl.open(name);
    } catch {
        return null;
    }
}


/**
 * Check downloaded bytes against a registry row: exact length and sha256.
 *
 * The deploy already verified the hash of what it staged, but a corrupted cache
 * entry, a stale service-worker response, or a truncated transfer would
 * otherwise load silently and produce a plausible wrong mask.
 *
 * @param {Uint8Array} bytes
 * @param {{id: string, bytes: number, sha256: string}} row
 * @param {object} [subtle] WebCrypto; injected so this is testable in Node
 * @returns {Promise<{verified: boolean, digest: string|null}>}
 * @throws {ModelError} on mismatch
 */
export async function verifyModelBytes(bytes, row, subtle) {
    if (bytes.length !== row.bytes) {
        throw new ModelError(
            MODEL_ERROR_CODES.NETWORK,
            `model '${row.id}' is ${bytes.length} bytes, expected ${row.bytes}; refusing to load a partial download`
        );
    }

    if (!subtle?.digest) {
        // No WebCrypto: accept on length alone, but say so loudly.
        return { verified: false, digest: null };
    }

    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    if (hex !== row.sha256) {
        throw new ModelError(
            MODEL_ERROR_CODES.NETWORK,
            `model '${row.id}' failed its hash check (got ${hex.slice(0, 16)}…); refusing to load`
        );
    }
    return { verified: true, digest: hex };
}


/**
 * Is a cached copy present? Existence only — no bytes are read, so this is
 * cheap enough to call at boot for three files totalling ~90 MB. Actually
 * reading them to prove presence would allocate 90 MB at startup for no reason.
 */
export async function isCached(url, { cache } = {}) {
    if (!cache || typeof cache.match !== 'function') return false;
    try {
        return (await cache.match(url)) != null;
    } catch {
        return false;
    }
}
