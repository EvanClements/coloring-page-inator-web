/// <reference lib="webworker" />
/**
 * Service worker template.
 *
 * `sw.js` is GENERATED from this file by `scripts/gen-sw-manifest.mjs`, which
 * fills in the three template markers below (version, precache list, runtime
 * list). Do not edit sw.js.
 *
 * Two cache tiers, deliberately:
 *
 * - [
    "./app.js",
    "./icons/apple-touch-icon.png",
    "./icons/icon-192.png",
    "./icons/icon-512.png",
    "./index.html",
    "./manifest.webmanifest",
    "./pipeline/backend-pref.js",
    "./pipeline/backend.js",
    "./pipeline/colour.js",
    "./pipeline/constants.js",
    "./pipeline/diagnostics.js",
    "./pipeline/edt.js",
    "./pipeline/model-store.js",
    "./pipeline/ort-env.js",
    "./pipeline/protocol.js",
    "./pipeline/segmenters.js",
    "./pipeline/stage1-ingest.js",
    "./pipeline/stage3-photo.js",
    "./pipeline/stage4-flat.js",
    "./pipeline/stage5-print.js",
    "./pipeline/stage6-export.js",
    "./pipeline/storage.js",
    "./pipeline/unionfind.js",
    "./pipeline/worker-runtime.js",
    "./vendor/ort/ort-wasm-simd-threaded.asyncify.mjs",
    "./vendor/ort/ort.webgpu.bundle.min.mjs",
    "./worker.js"
] is fetched during `install`. It is the app shell plus the
 *   ~0.12 MB ORT entry point: small enough that activation is not delayed.
 * - [
    "./models/line-drawings.onnx",
    "./vendor/models/ormbg-uint8.onnx",
    "./vendor/ort/ort-wasm-simd-threaded.asyncify.wasm"
] is the 29.5 MB JSEP wasm and the 44 MB model. Prefetching those
 *   at install would mean a 74 MB download before the app becomes usable, which
 *   is hostile on cellular and delays the very first launch. They are cached on
 *   their first successful fetch instead -- and that fetch is behind an explicit
 *   user action with a progress bar.
 *
 * Both tiers end up in the same Cache, so after first use everything is
 * offline. The difference is only *when* it is fetched.
 */

const VERSION = 'e99c6b370985';
const CACHE = `cpi-${VERSION}`;
const PRECACHE = [
    "./app.js",
    "./icons/apple-touch-icon.png",
    "./icons/icon-192.png",
    "./icons/icon-512.png",
    "./index.html",
    "./manifest.webmanifest",
    "./pipeline/backend-pref.js",
    "./pipeline/backend.js",
    "./pipeline/colour.js",
    "./pipeline/constants.js",
    "./pipeline/diagnostics.js",
    "./pipeline/edt.js",
    "./pipeline/model-store.js",
    "./pipeline/ort-env.js",
    "./pipeline/protocol.js",
    "./pipeline/segmenters.js",
    "./pipeline/stage1-ingest.js",
    "./pipeline/stage3-photo.js",
    "./pipeline/stage4-flat.js",
    "./pipeline/stage5-print.js",
    "./pipeline/stage6-export.js",
    "./pipeline/storage.js",
    "./pipeline/unionfind.js",
    "./pipeline/worker-runtime.js",
    "./vendor/ort/ort-wasm-simd-threaded.asyncify.mjs",
    "./vendor/ort/ort.webgpu.bundle.min.mjs",
    "./worker.js"
];
const RUNTIME = [
    "./models/line-drawings.onnx",
    "./vendor/models/ormbg-uint8.onnx",
    "./vendor/ort/ort-wasm-simd-threaded.asyncify.wasm"
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(CACHE);
            // Individually, so one 404 does not discard the whole shell.
            await Promise.all(
                PRECACHE.map(async (url) => {
                    try {
                        await cache.add(new Request(url, { cache: 'reload' }));
                    } catch (err) {
                        console.warn('[sw] precache miss', url, err?.message ?? err);
                    }
                })
            );
            await self.skipWaiting();
        })()
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        (async () => {
            const keys = await caches.keys();
            await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
            await self.clients.claim();
        })()
    );
});

const RUNTIME_SET = new Set(RUNTIME.map((url) => new URL(url, self.location.href).pathname));

async function cacheFirst(request) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(request);
    if (hit) return hit;

    try {
        const response = await fetch(request);
        // Only cache complete, same-origin, successful responses. A partial
        // (206) or opaque response must never enter the cache.
        if (response.ok && response.status === 200 && response.type === 'basic') {
            cache.put(request, response.clone()).catch(() => {});
        }
        return response;
    } catch (err) {
        // Offline navigation: serve the shell so the app still boots.
        if (request.mode === 'navigate') {
            const shell = await cache.match(new URL('./index.html', self.location.href).href);
            if (shell) return shell;
        }
        throw err;
    }
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return; // cross-origin: leave alone

    event.respondWith(cacheFirst(request));
});
