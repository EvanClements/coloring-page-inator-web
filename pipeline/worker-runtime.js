/**
 * Worker runtime: protocol dispatch, diagnostics wiring, backend probe.
 *
 * Kept separate from `worker.js` so it can be exercised with a fake `self` in
 * Node. `worker.js` is then a five-line bootstrap that supplies the real
 * platform (createImageBitmap, OffscreenCanvas) and the real global.
 *
 * Stage bodies are stubs at this point on purpose: they emit `progress` and
 * `log` so the whole message path, the backend probe and the diagnostics
 * stream can be verified on device before any pixel code exists.
 *
 * DOM-free: every global is injected.
 */
import { createLog, installGlobalCapture, guard } from './diagnostics.js';
import { probeBackend, describeBackend } from './backend.js';
import { ingestBlob } from './stage1-ingest.js';
import { rasterizePrint } from './stage5-print.js';
import { buildFlatLineMap, upscaleRGBA } from './stage4-flat.js';
import { configureOrt, providerList, describeOrt, ORT_WASM_FILE, ORT_WASM_BYTES, ORT_WASM_SHA256 } from './ort-env.js';
import { runSegmentation, runLineExtraction } from './stage3-photo.js';
import { getSegmenter, modelUrl, LINE_MODEL, DEFAULT_SEGMENTER_ID } from './segmenters.js';
import { loadModelBytes, openModelCache, verifyModelBytes, isCached } from './model-store.js';
import { areaAveragePreview, fitPreviewSize, encodePng1Bit } from './stage6-export.js';
import { DIAGNOSTICS, PRINT, FLAT } from './constants.js';
import { IN, OUT, ProtocolError, validateInbound } from './protocol.js';

/**
 * @param {object} scope `self` inside a Worker
 * @param {{platform?: {decode: Function, makeCanvas: Function}, now?: () => number}} [deps]
 */
export function createRuntime(scope, deps = {}) {
    const log = createLog({ capacity: DIAGNOSTICS.capacity, now: deps.now });
    const detachCapture = installGlobalCapture(log, scope);

    const state = {
        initialized: false,
        backend: null,
        ingest: null,
        // route -> { data: Float32Array, w, h }
        lineMaps: { flat: null, photo: null },
        photoMask: null,
        ort: null,
        models: {},
        sessions: {},
        selected: null,
    };

    function emit(message, transfer) {
        try {
            scope.postMessage(message, transfer);
        } catch (err) {
            // A structured-clone failure must not silence the Worker.
            log.error('worker', `postMessage failed: ${err?.message ?? err}`, { type: message?.type });
        }
    }

    function emitError(stage, err) {
        emit({
            type: OUT.ERROR,
            stage,
            message: err?.message ?? String(err),
            stack: err?.stack,
        });
    }

    function progress(stage, pct) {
        emit({ type: OUT.PROGRESS, stage, pct: Math.max(0, Math.min(100, Math.round(pct))) });
    }

    // Mirror every log line to the main thread: the in-page panel is the only
    // console available on the target device (SPEC §8).
    log.subscribe((entry) => {
        emit({
            type: OUT.LOG,
            seq: entry.seq,
            ts: entry.ts,
            level: entry.level,
            category: entry.category,
            message: entry.message,
            data: entry.data,
        });
    });

    /** Create (or reuse) an InferenceSession for a model. */
    async function ensureSession(kind, bytes, id) {
        const cached = state.sessions[kind];
        if (cached && cached.id === id) return cached.session;
        const session = await state.ort.InferenceSession.create(bytes, {
            executionProviders: providerList(state.backend),
            graphOptimizationLevel: 'all',
        });
        state.sessions[kind] = { id, session };
        return session;
    }

    /** Stage 3: segmentation -> composite -> line extraction. */
    async function buildPhotoLineMap(useMask = false) {
        if (!state.ingest) throw new Error('no ingested image to render');
        if (!state.ort) throw new Error('onnxruntime-web is not available; the photo route is disabled');

        let mask = null;
        let maskEdge = 0;

        if (useMask) {
            const row = getSegmenter(DEFAULT_SEGMENTER_ID);
            let model = state.models[row.id];
            if (!model) {
                // The UI may have learned from the cache check that the model is
                // present without the Worker having read it yet. Load it now: this
                // is a cache hit and costs no network.
                const asset = photoAssetPlan().find((a) => a.modelId === row.id);
                const cache = await openModelCache(deps.cachesImpl);
                const bytes = await loadModelBytes(asset.url, { fetchImpl: deps.fetchImpl, cache });
                await verifyModelBytes(bytes, asset, deps.subtle ?? globalThis.crypto?.subtle);
                state.models[row.id] = { row, bytes };
                model = state.models[row.id];
            }

            progress('photo.mask', 10);
            const segSession = await ensureSession('segmenter', model.bytes, row.id);
            const segmentation = await runSegmentation(
                state.ort,
                segSession,
                state.ingest.rgba,
                state.ingest.w,
                state.ingest.h,
                row
            );

            if (segmentation.guard.usable) {
                log.info('stage', `mask ok (${segmentation.edge}px)`);
                mask = segmentation.mask;
                maskEdge = segmentation.edge;
            } else {
                log.warn(
                    'stage',
                    `mask unusable (${segmentation.guard.reason}); continuing without masking`
                );
            }
        } else {
            log.info('stage', 'photo route: full frame (masking off)');
        }

        progress('photo.lines', 55);

        let lineBytes = state.models[LINE_MODEL.id]?.bytes;
        if (!lineBytes) {
            const base = (deps.modelBaseUrl ?? './').replace(/\/?$/, '/');
            lineBytes = await loadModelBytes(`${base}${LINE_MODEL.path}`, {
                fetchImpl: deps.fetchImpl,
                cache: await openModelCache(deps.cachesImpl),
            });
            await verifyModelBytes(
                lineBytes,
                { id: LINE_MODEL.id, bytes: LINE_MODEL.bytes, sha256: LINE_MODEL.sha256 },
                deps.subtle ?? globalThis.crypto?.subtle
            );
            state.models[LINE_MODEL.id] = { row: LINE_MODEL, bytes: lineBytes };
        }

        const lineSession = await ensureSession('line', lineBytes, LINE_MODEL.id);
        const lines = await runLineExtraction(
            state.ort,
            lineSession,
            state.ingest.rgba,
            state.ingest.w,
            state.ingest.h,
            mask,
            maskEdge
        );

        state.lineMaps.photo = { data: lines.data, w: lines.w, h: lines.h };
        state.photoMask = useMask;
        log.info(
            'stage',
            `photo line map ${lines.w}x${lines.h}${lines.inverted ? ' (polarity inverted)' : ''}`
        );
    }

    /**
     * Everything the photo route needs, in one list. The wasm is included even
     * though ORT fetches it itself: prefetching it here warms the service
     * worker cache, so the first render does not stall on 28 MB of wasm.
     */
    function photoAssetPlan() {
        if (deps.photoAssets) return deps.photoAssets();
        const base = (deps.modelBaseUrl ?? './').replace(/\/?$/, '/');
        const ortBase = (deps.ortBaseUrl ?? './vendor/ort/').replace(/\/?$/, '/');
        const row = getSegmenter(DEFAULT_SEGMENTER_ID);
        return [
            {
                id: 'ort-wasm',
                url: `${ortBase}${ORT_WASM_FILE}`,
                bytes: ORT_WASM_BYTES,
                sha256: ORT_WASM_SHA256,
            },
            {
                id: 'segmenter',
                url: modelUrl(row, base),
                bytes: row.bytes,
                sha256: row.sha256,
                modelId: row.id,
                row,
            },
            {
                id: 'line-model',
                url: `${base}${LINE_MODEL.path}`,
                bytes: LINE_MODEL.bytes,
                sha256: LINE_MODEL.sha256,
                modelId: LINE_MODEL.id,
                row: LINE_MODEL,
            },
        ];
    }

    const handlers = {
        async [IN.INIT](msg) {
            progress('init', 5);
            const probed = await probeBackend(scope);
            const backend =
                msg.forceProvider === 'wasm'
                    ? { provider: 'wasm', f16: false, reason: 'forced by the caller' }
                    : msg.forceProvider === 'webgpu' && probed.provider !== 'webgpu'
                      ? { ...probed, provider: 'wasm', reason: 'webgpu requested but unavailable' }
                      : probed;
            state.backend = backend;
            if (msg.forceProvider) log.warn('backend', `provider forced to ${backend.provider}`);
            state.initialized = true;

            log.info('backend', describeBackend(backend), { ...backend });
            emit({ type: OUT.BACKEND, provider: backend.provider, f16: backend.f16 });

            if (deps.ortLoader) {
                try {
                    const ort = await deps.ortLoader();
                    // 1 thread: multi-threaded WASM needs COOP/COEP, which the
                    // static host cannot send (SPEC §2.2).
                    configureOrt(ort, { baseUrl: deps.ortBaseUrl, threads: 1 });
                    state.ort = ort;
                    log.info(
                        'backend',
                        `${describeOrt(ort)} loaded; provider order ${providerList(backend).join(' > ')}`
                    );
                } catch (err) {
                    // The flat route needs no runtime, so a missing or broken
                    // ORT must not take the whole app down.
                    log.warn(
                        'backend',
                        `onnxruntime-web unavailable (${err?.message ?? err}); flat route still works`
                    );
                }
            }

            // Only when the probe failed — a forced-WASM start has a working
            // adapter and saying otherwise is misleading.
            if (backend.provider === 'wasm' && !msg.forceProvider) {
                log.warn(
                    'backend',
                    'no WebGPU adapter: running on WASM, expect this to be slow. ' +
                        'Photo mode may take tens of seconds.'
                );
            }

            progress('init', 100);
        },

        async [IN.INGEST](msg) {
            if (!deps.platform) throw new Error('no ingest platform supplied to the worker runtime');

            progress('ingest', 5);
            const stop = log.timer('ingest', 'stage1');

            // An ingest discards all prior state (SPEC §3.0).
            state.lineMaps = { flat: null, photo: null };
            state.selected = null;

            const result = await ingestBlob(msg.blob, deps.platform, { logger: log });
            state.ingest = result;

            stop({ src: `${result.srcW}x${result.srcH}`, work: `${result.w}x${result.h}` });
            log.info(
                'ingest',
                `${result.srcW}x${result.srcH} -> ${result.w}x${result.h} (scale ${result.scale.toFixed(3)})`
            );

            // The flat route is always computed on ingest (SPEC §3.2): it is
            // pure JavaScript, so there is no reason to gate it, and it is the
            // route that works with no model downloaded at all.
            progress('flat', 40);
            // Small sources are upscaled before quantising: the route's 3x3
            // morphology erases stripes/wordmarks that are only a few pixels
            // wide (SPEC §3.4).
            const flatSource = upscaleRGBA(result.rgba, result.w, result.h, FLAT.minLongEdge);
            if (flatSource.w !== result.w) {
                log.info(
                    'stage',
                    `flat route upscaled ${result.w}x${result.h} -> ${flatSource.w}x${flatSource.h}`
                );
            }
            const flat = buildFlatLineMap(flatSource.rgba, flatSource.w, flatSource.h, { logger: log });
            state.lineMaps.flat = { data: flat.data, w: flat.w, h: flat.h };
            log.info('stage', `flat line map: k=${flat.k} ${flat.w}x${flat.h}`);

            progress('ingest', 100);
        },

        async [IN.RENDER](msg) {
            if (msg.route === 'photo' && (!state.lineMaps.photo || state.photoMask !== msg.mask)) {
                await buildPhotoLineMap(msg.mask);
            }
            const entry = state.lineMaps[msg.route];

            // No line map for this route yet: the stage that produces it is not
            // implemented. Say so, rather than emitting a plausible-looking
            // blank page.
            if (!entry) {
                progress('render', 0);
                emit({
                    type: OUT.RESULT,
                    route: msg.route,
                    previewBitmap: null,
                    meta: {
                        stub: true,
                        reason: `no ${msg.route} line map yet`,
                        paper: msg.paper,
                        orientation: msg.orientation,
                        density: msg.density,
                        thickness: msg.thickness,
                        source: state.ingest ? { w: state.ingest.w, h: state.ingest.h } : null,
                    },
                });
                progress('render', 100);
                return;
            }

            progress('render', 10);
            const out = rasterizePrint({
                lineMap: entry.data,
                srcW: entry.w,
                srcH: entry.h,
                paper: msg.paper,
                orientation: msg.orientation,
                density: msg.density,
                thickness: msg.thickness,
                hollowThick: PRINT.hollowThick,
                logger: log,
            });
            progress('render', 90);

            state.print = out;
            state.selected = msg.route;

            // Preview at the canvas's real device-pixel size, area-averaged, so
            // what is on screen matches what prints (SPEC §3.6.1).
            let previewBitmap = null;
            let preview = null;
            if (msg.previewW && msg.previewH && deps.platform?.createPreviewBitmap) {
                const size = fitPreviewSize(
                    out.layout.pageW,
                    out.layout.pageH,
                    msg.previewW,
                    msg.previewH
                );
                const shot = areaAveragePreview(
                    out.finalBinary,
                    out.layout.pageW,
                    out.layout.pageH,
                    size.w,
                    size.h
                );
                preview = { w: shot.w, h: shot.h };
                try {
                    previewBitmap = await deps.platform.createPreviewBitmap(shot);
                } catch (err) {
                    log.warn('stage', `preview bitmap failed: ${err?.message ?? err}`);
                }
            }

            emit(
                {
                    type: OUT.RESULT,
                    route: msg.route,
                    previewBitmap,
                    meta: {
                        stub: false,
                        previewPending: previewBitmap === null,
                        route: msg.route,
                        threshold: out.threshold,
                        coverage: Number(out.coverage.toFixed(4)),
                        unreachable: out.unreachable,
                        page: { w: out.layout.pageW, h: out.layout.pageH },
                        fitted: out.layout.rect,
                        orientation: out.layout.orientation,
                        paper: out.layout.paper,
                        thickness: msg.thickness,
                        stats: out.stats,
                        preview,
                    },
                },
                previewBitmap ? [previewBitmap] : undefined
            );
            progress('render', 100);
        },

        async [IN.PREPARE](msg) {
            const plan = photoAssetPlan();

            // Existence-only check: lets a fresh page load learn that photo mode
            // is already cached without reading 90 MB just to prove it.
            if (msg.cachedOnly) {
                const cache = await openModelCache(deps.cachesImpl);
                const allCached = cache && (await Promise.all(plan.map((a) => isCached(a.url, { cache })))).every(Boolean);
                if (allCached) {
                    const total = plan.reduce((sum, a) => sum + a.bytes, 0);
                    log.info('model', 'photo mode already cached');
                    emit({ type: OUT.MODEL_STATUS, id: 'photo', state: 'ready', loaded: total, total });
                } else {
                    emit({ type: OUT.MODEL_STATUS, id: 'photo', state: 'absent' });
                }
                return;
            }

            const total = plan.reduce((sum, a) => sum + a.bytes, 0);
            let completed = 0;
            let lastBucket = -1;

            emit({ type: OUT.MODEL_STATUS, id: 'photo', state: 'downloading', loaded: 0, total });
            const cache = await openModelCache(deps.cachesImpl);

            for (const asset of plan) {
                const bytes = await loadModelBytes(asset.url, {
                    fetchImpl: deps.fetchImpl,
                    cache,
                    onProgress: (loaded) => {
                        const overall = completed + Math.min(loaded, asset.bytes);
                        const bucket = Math.floor((overall / total) * 50); // 2% steps
                        if (bucket !== lastBucket) {
                            lastBucket = bucket;
                            emit({
                                type: OUT.MODEL_STATUS,
                                id: 'photo',
                                state: 'downloading',
                                loaded: overall,
                                total,
                            });
                        }
                    },
                });

                await verifyModelBytes(
                    bytes,
                    { id: asset.id, bytes: asset.bytes, sha256: asset.sha256 },
                    deps.subtle ?? globalThis.crypto?.subtle
                );
                if (asset.modelId) {
                    state.models[asset.modelId] = { row: asset.row, bytes };
                    log.info('model', `${asset.id} ready (${bytes.length} bytes)`);
                } else {
                    log.info('model', `${asset.id} cached (${bytes.length} bytes)`);
                }
                completed += asset.bytes;
            }

            state.prepared = true;
            log.info('model', `photo mode ready (${total} bytes prepared)`);
            emit({ type: OUT.MODEL_STATUS, id: 'photo', state: 'ready', loaded: total, total });
        },

        async [IN.DOWNLOAD_MODEL](msg) {
            const row = getSegmenter(msg.id);
            const url = modelUrl(row, deps.modelBaseUrl ?? './');

            emit({ type: OUT.MODEL_STATUS, id: row.id, state: 'downloading', loaded: 0, total: row.bytes });

            const cache = await openModelCache(deps.cachesImpl);
            let lastBucket = -1;
            const bytes = await loadModelBytes(url, {
                fetchImpl: deps.fetchImpl,
                cache,
                onProgress: (loaded, total) => {
                    const pct = total ? Math.floor((loaded / total) * 100) : 0;
                    const bucket = Math.floor(pct / 5);
                    if (bucket !== lastBucket) {
                        lastBucket = bucket;
                        emit({
                            type: OUT.MODEL_STATUS,
                            id: row.id,
                            state: 'downloading',
                            loaded,
                            total: total ?? row.bytes,
                        });
                    }
                },
            });

            const subtle = deps.subtle ?? globalThis.crypto?.subtle;
            const check = await verifyModelBytes(bytes, row, subtle);
            if (check.verified) log.info('model', `${row.id}: sha256 verified`);
            else log.warn('model', 'crypto.subtle unavailable; model accepted on length alone');

            state.models[row.id] = { row, bytes };
            log.info('model', `${row.id} ready (${bytes.length} bytes)`);
            emit({
                type: OUT.MODEL_STATUS,
                id: row.id,
                state: 'ready',
                loaded: bytes.length,
                total: row.bytes,
            });
        },

        async [IN.EXPORT]() {
            if (!state.print) throw new Error('nothing to export yet; render a route first');
            const { finalBinary, layout } = state.print;

            progress('export', 10);
            const stop = log.timer('export', 'png');
            const bytes = await encodePng1Bit({
                binary: finalBinary,
                width: layout.pageW,
                height: layout.pageH,
            });
            stop({ bytes: bytes.length });

            progress('export', 100);
            // Transfer the buffer: a 1 MB PNG copied across the boundary for no
            // reason is the kind of thing that only shows up on a phone.
            emit(
                {
                    type: OUT.EXPORT,
                    bytes,
                    width: layout.pageW,
                    height: layout.pageH,
                },
                [bytes.buffer]
            );
        },

        async [IN.DIAGNOSTICS]() {
            const entries = log.entries();
            emit({ type: OUT.LOG, batch: true, entries });
        },

        async [IN.COMPARE](msg) {
            log.warn('worker', `compare harness is dev-only and not wired yet (${msg.models.join(', ')})`);
            throw new Error('compare is only available in dev.html');
        },
    };

    /** Wrapped so a throw becomes a reported error instead of a dead Worker. */
    const guarded = Object.fromEntries(
        Object.entries(handlers).map(([type, fn]) => [
            type,
            guard(fn, log, {
                category: 'worker',
                label: type,
                onError: (err) => emitError(type, err),
            }),
        ])
    );

    async function dispatch(raw) {
        let msg;
        try {
            msg = validateInbound(raw);
        } catch (err) {
            if (err instanceof ProtocolError) {
                log.error('worker', `rejected message: ${err.message}`, {
                    type: err.type,
                    field: err.field,
                });
            }
            emitError('protocol', err);
            return;
        }

        const handler = guarded[msg.type];
        if (!handler) {
            emitError('protocol', new Error(`no handler for ${msg.type}`));
            return;
        }

        await handler(msg);
    }

    return {
        dispatch,
        log,
        state,
        dispose() {
            detachCapture();
            log.clear();
        },
    };
}
