/**
 * App shell: controls, state machine, diagnostics.
 *
 * This module owns every DOM access; the pipeline modules stay pure (SPEC §2.5).
 *
 * State the UI must be able to show (SPEC §11.2):
 *   idle · decoding · rendering-flat · model-required · model-downloading ·
 *   rendering-photo · slow-backend · done · error
 */
import { createLog, mergeLogs, formatEntry, envSnapshot } from './pipeline/diagnostics.js';
import { requestPersistence, storageEstimate, describeStorage, formatBytes } from './pipeline/storage.js';
import { PRINT } from './pipeline/constants.js';
import {
    loadPreference,
    savePreference,
    resolveForceProvider,
    markWebgpuAttempt,
    clearWebgpuAttempt,
    hadWebgpuCrash,
} from './pipeline/backend-pref.js';

const el = {
    file: document.getElementById('file'),
    status: document.getElementById('status'),
    progress: document.getElementById('progress'),
    preview: document.getElementById('preview'),
    previewNote: document.getElementById('previewNote'),
    save: document.getElementById('save'),
    diagnostics: document.getElementById('diagnostics'),
    backend: document.getElementById('backend'),
    log: document.getElementById('log'),
    routeFlat: document.getElementById('routeFlat'),
    routePhoto: document.getElementById('routePhoto'),
    routeNote: document.getElementById('routeNote'),
    modelRow: document.getElementById('modelRow'),
    downloadModel: document.getElementById('downloadModel'),
    modelNote: document.getElementById('modelNote'),
    density: document.getElementById('density'),
    densityVal: document.getElementById('densityVal'),
    thickness: document.getElementById('thickness'),
    thicknessVal: document.getElementById('thicknessVal'),
    mask: document.getElementById('mask'),
    paper: document.getElementById('paper'),
    orientationNote: document.getElementById('orientationNote'),
};

/** Per-route copy. Numeric defaults and bounds come from PRINT (SPEC §7.2). */
const ROUTE_DEFAULTS = {
    flat: { label: 'Flat: colour regions as outlines. No model, instant.' },
    photo: { label: 'Photo: subject mask, then edge drawing. Needs the model.' },
};

const MODEL_ID = 'ormbg-uint8';
// Mirrors pipeline/segmenters.js; only used for pre-download copy.
const MODEL_BYTES = 44315205;
// First photo render also pulls the asyncify wasm and the line model; both are
// runtime-cached on first fetch rather than precached at install.
const RUNTIME_BYTES = 28747738 + 17193338;

const local = createLog({ capacity: 512 });
let workerEntries = [];
const WORKER_LOG_CAP = 512;

let worker = null;
let persistenceAsked = false;
let backendPreference = 'wasm';
let state = {
    provider: null,
    route: 'flat',
    hasIngest: false,
    modelReady: false,
    busy: false,
    lastResult: null,
    downloading: false,
};

let renderTimer = null;
let pendingExport = null;

/**
 * Crash breadcrumb. If WebKit kills the tab for memory, the in-memory log is
 * gone and the reload looks like "the page just refreshed". Writing the last
 * lines synchronously to sessionStorage means the next boot can show where the
 * previous session died.
 */
const TRACE_KEY = 'cpi-trace-v1';
const TRACE_LIMIT = 80;
let trace = [];
/** Previous session's trace, kept so copyDiagnostics can include it. */
let restoredTrace = [];

function loadTrace() {
    try {
        const raw = sessionStorage.getItem(TRACE_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
}

function recordTrace(line) {
    trace.push(`${new Date().toISOString()} ${line}`);
    if (trace.length > TRACE_LIMIT) trace.shift();
    try {
        sessionStorage.setItem(TRACE_KEY, JSON.stringify(trace));
    } catch {
        /* storage may be unavailable; tracing is best-effort */
    }
}

// ---------------------------------------------------------------- rendering

function appendLog(text, cls = '') {
    const line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = text;
    el.log.appendChild(line);
    while (el.log.childElementCount > WORKER_LOG_CAP) el.log.firstElementChild.remove();
    el.log.scrollTop = el.log.scrollHeight;
}

function levelClass(level) {
    return level === 'error' ? 'error' : level === 'warn' ? 'warn' : level === 'debug' ? 'dim' : '';
}

function setStatus(text) {
    el.status.textContent = text;
}

function setProgress(pct) {
    if (pct === null) {
        el.progress.hidden = true;
        el.progress.value = 0;
        return;
    }
    el.progress.hidden = false;
    el.progress.value = Math.max(0, Math.min(100, pct));
}

function syncControls() {
    const { route, hasIngest, modelReady, busy } = state;
    el.routeFlat.setAttribute('aria-pressed', String(route === 'flat'));
    el.routePhoto.setAttribute('aria-pressed', String(route === 'photo'));
    el.routeNote.textContent = ROUTE_DEFAULTS[route].label;

    const needsModel = route === 'photo' && !modelReady;
    el.modelRow.hidden = !needsModel;
    el.modelNote.textContent = needsModel
        ? `${formatBytes(MODEL_BYTES + RUNTIME_BYTES)} one-time download, cached after`
        : '';
    // Only reset the label when a download is not in flight, otherwise every
    // progress tick would overwrite "Downloading… N%" with the idle text.
    if (needsModel && !state.downloading) {
        el.downloadModel.textContent = `Download photo mode (${formatBytes(MODEL_BYTES + RUNTIME_BYTES)})`;
    }

    // The density slider must not offer values the route cannot produce: flat
    // ink *is* region boundaries, so its ceiling is far lower than photo's.
    const range = PRINT.inkTargetRange[route];
    el.density.min = String(range[0] * 100);
    el.density.max = String(range[1] * 100);

    const ready = hasIngest && !busy && !needsModel;
    for (const node of [el.density, el.thickness, el.paper, el.routeFlat, el.routePhoto]) {
        node.disabled = busy;
    }
    el.density.disabled = busy || !hasIngest;
    el.thickness.disabled = busy || !hasIngest;
    el.paper.disabled = busy || !hasIngest;
    el.mask.disabled = busy || !hasIngest || route !== 'photo';
    el.save.disabled = !state.lastResult || busy;
}

function setState(next, detail = '') {
    state.busy = next === 'decoding' || next === 'rendering-flat' || next === 'rendering-photo' || next === 'model-downloading';
    syncControls();

    const messages = {
        idle: 'Choose an image to begin.',
        decoding: 'Reading image…',
        'rendering-flat': 'Rendering (flat)…',
        'rendering-photo': 'Rendering (photo)…',
        'model-required': 'Photo mode needs the model. Download it once; it is cached after that.',
        'model-downloading': `Downloading model… ${detail}`,
        'slow-backend': 'No WebGPU here — this will be slow.',
        done: 'Rendered.',
        error: `Error: ${detail}`,
    };
    setStatus(messages[next] ?? next);
}

// ------------------------------------------------------------------ worker

function requestRender() {
    if (!state.hasIngest) return;
    if (state.route === 'photo' && !state.modelReady) {
        setState('model-required');
        return;
    }

    const dpr = window.devicePixelRatio || 1;
    const boxW = Math.round(Math.min(window.innerWidth, 900) * dpr);
    const boxH = Math.round(Math.max(320, window.innerHeight * 0.8) * dpr);

    // The marker lets the next boot tell a tab kill from an ordinary failure:
    // it is cleared only when a result comes back.
    if (state.route === 'photo' && state.provider === 'webgpu') {
        markWebgpuAttempt(localStorage);
    }

    setState(state.route === 'photo' ? 'rendering-photo' : 'rendering-flat');
    worker.postMessage({
        type: 'render',
        route: state.route,
        paper: el.paper.value,
        density: Number(el.density.value) / 100,
        thickness: Number(el.thickness.value),
        mask: el.mask.checked,
        previewW: boxW,
        previewH: boxH,
    });
}

function scheduleRender() {
    if (renderTimer) clearTimeout(renderTimer);
    // Sliders fire continuously; Stage 5 on an 8.4 M-pixel page is ~0.5 s, so
    // coalesce rather than queue a render per input event.
    renderTimer = setTimeout(() => {
        renderTimer = null;
        requestRender();
    }, 150);
}

function handleWorkerMessage(event) {
    const msg = event.data;

    if (msg.type === 'progress') recordTrace(`progress ${msg.stage} ${msg.pct}%`);
    else if (msg.type === 'error') recordTrace(`ERROR [${msg.stage}] ${msg.message}`);
    else if (msg.type === 'log' && !msg.batch) recordTrace(`${msg.level} ${msg.category} ${msg.message}`);

    switch (msg.type) {
        case 'backend':
            state.provider = msg.provider;
            el.backend.textContent = `${msg.provider}${msg.f16 ? ' + f16' : ''}`;
            el.backend.className = msg.provider;
            if (msg.provider === 'wasm') local.info('backend', `running on WASM (preference: ${backendPreference})`);
            break;

        case 'progress':
            if (msg.stage === 'export') {
                setProgress(msg.pct);
                break;
            }
            setProgress(msg.pct);
            if (msg.stage === 'ingest' && msg.pct >= 100) {
                setProgress(null);
                requestRender();
            }
            break;

        case 'log':
            if (msg.batch) {
                workerEntries = msg.entries ?? [];
                el.log.replaceChildren();
                for (const entry of workerEntries) appendLog(formatEntry(entry), levelClass(entry.level));
            } else {
                const entry = { ...msg };
                delete entry.type;
                workerEntries.push(entry);
                if (workerEntries.length > WORKER_LOG_CAP) workerEntries.shift();
                appendLog(formatEntry(entry), levelClass(entry.level));
            }
            break;

        case 'model-status':
            handleModelStatus(msg);
            break;

        case 'result':
            showResult(msg);
            break;

        case 'export':
            if (pendingExport) {
                const { resolve } = pendingExport;
                pendingExport = null;
                resolve(msg);
            }
            break;

        case 'error':
            appendLog(`ERROR [${msg.stage}] ${msg.message}`, 'error');
            state.downloading = false;
            el.downloadModel.disabled = false;
            if (pendingExport) {
                const { reject } = pendingExport;
                pendingExport = null;
                reject(new Error(msg.message));
            }
            setState('error', msg.message);
            setProgress(null);
            break;

        default:
            appendLog(JSON.stringify(msg), 'dim');
    }
}

function handleModelStatus(msg) {
    if (msg.state === 'downloading') {
        state.downloading = true;
        const pct = msg.total ? Math.round((msg.loaded / msg.total) * 100) : 0;
        el.downloadModel.textContent = `Downloading… ${pct}%`;
        setState('model-downloading', describeStorage(null, msg));
    } else if (msg.state === 'ready') {
        state.downloading = false;
        state.modelReady = true;
        el.downloadModel.textContent = 'Model ready';
        if (state.route === 'photo') {
            if (state.hasIngest) requestRender();
            else setState('idle');
        }
    } else if (msg.state === 'absent') {
        state.downloading = false;
        state.modelReady = false;
        syncControls();
    } else if (msg.state === 'error') {
        state.downloading = false;
        el.downloadModel.disabled = false;
        el.downloadModel.textContent = 'Download failed — retry';
        setState('error', 'model download failed');
    }
    syncControls();
}

function showResult(msg) {
    const meta = msg.meta ?? {};
    state.lastResult = meta;
    // A render completed, so the previous WebGPU attempt did not crash.
    if (state.provider === 'webgpu') clearWebgpuAttempt(localStorage);

    if (msg.previewBitmap) {
        const bmp = msg.previewBitmap;
        el.preview.width = bmp.width;
        el.preview.height = bmp.height;
        el.preview.getContext('2d').drawImage(bmp, 0, 0);
        el.preview.hidden = false;
        bmp.close?.();
        el.previewNote.textContent =
            `${meta.page?.w}×${meta.page?.h} ${meta.paper ?? ''} ${meta.orientation ?? ''}` +
            ` · ink ${(meta.coverage * 100).toFixed(1)}%`;
        el.orientationNote.textContent = meta.orientation
            ? `${meta.orientation} (follows the source aspect)`
            : '';
        setState('done');
    } else if (meta.stub) {
        el.previewNote.textContent = `No preview yet: ${meta.reason ?? 'stage not implemented'}.`;
        setState('done');
    } else {
        el.previewNote.textContent = 'Preview pending.';
    }

    setProgress(null);
    syncControls();
}

// ------------------------------------------------------------ model + boot

function requestModelDownload() {
    el.downloadModel.disabled = true;
    setState('model-downloading', 'starting…');
    // One gate for everything photo mode needs: segmenter, line model, and the
    // ORT wasm. Initial setup is slower; every later render is cached.
    worker.postMessage({ type: 'prepare', route: 'photo' });
}

function toggleRoute(route) {
    if (state.route === route) return;
    state.route = route;
    // Give the new route its own density and width defaults and bounds.
    el.density.value = String(PRINT.inkTarget[route] * 100);
    el.thickness.value = String(route === 'photo' ? PRINT.photoLineWidthPx : PRINT.lineWidthPx);
    syncControls();
    syncLabels();
    if (route === 'photo' && !state.modelReady) {
        setState('model-required');
        syncControls();
        // Re-check the cache: it may have been filled from another tab or
        // evicted since boot.
        worker.postMessage({ type: 'prepare', route: 'photo', cachedOnly: true });
        return;
    }
    requestRender();
}

// ------------------------------------------------------------- export/share

function requestExport() {
    return new Promise((resolve, reject) => {
        pendingExport = { resolve, reject };
        worker.postMessage({ type: 'export' });
    });
}

async function onSave() {
    if (!state.lastResult) return;
    try {
        setStatus('Preparing PNG…');
        const msg = await requestExport();
        const blob = new Blob([msg.bytes], { type: 'image/png' });
        const name = `coloring-page-${msg.width}x${msg.height}.png`;
        const file = new File([blob], name, { type: 'image/png' });

        if (navigator.canShare && navigator.canShare({ files: [file] })) {
            try {
                await navigator.share({ files: [file], title: 'Coloring page' });
                setState('done');
            } catch (err) {
                if (err?.name === 'AbortError') {
                    setStatus('Share cancelled.');
                    return;
                }
                throw err;
            }
        } else {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
            setState('done');
        }
    } catch (err) {
        setState('error', err?.message ?? String(err));
    }
}

// ------------------------------------------------------------------- input

async function onFileChosen(file) {
    if (!file) return;

    if (!persistenceAsked) {
        persistenceAsked = true;
        const persisted = await requestPersistence(navigator.storage);
        const estimate = await storageEstimate(navigator.storage);
        local.info('lifecycle', `storage persist=${persisted} ${describeStorage(estimate)}`);
    }

    el.preview.hidden = true;
    el.previewNote.textContent = 'Ingesting…';
    el.orientationNote.textContent = '';
    state.hasIngest = false;
    state.lastResult = null;
    setState('decoding');
    setProgress(0);

    appendLog(`ingest ${file.name} (${(file.size / 1e6).toFixed(2)} MB)`, 'dim');
    worker.postMessage({ type: 'ingest', blob: file });
    state.hasIngest = true;
}

// ------------------------------------------------------------ diagnostics

async function copyDiagnostics() {
    const merged = mergeLogs(workerEntries, local.entries());
    const env = envSnapshot(window);
    const lines = [
        'coloring-page-inator-web — diagnostics',
        `generated: ${new Date().toISOString()}`,
        ...(restoredTrace.length
            ? [
                  `previous session trace: ${restoredTrace.length} line(s) — `
                      + 'if the reload was not deliberate, this is where it stopped:',
                  ...restoredTrace,
                  '--- end previous session trace ---',
              ]
            : ['previous session trace: none']),
        ...Object.entries(env).map(([k, v]) => `${k}: ${v === undefined ? '-' : String(v)}`),
        `route: ${state.route} paper: ${el.paper.value} density: ${el.density.value}% thickness: ${el.thickness.value}`,
        `modelReady: ${state.modelReady}`,
        `entries: ${merged.length}`,
        '',
        ...merged.map(formatEntry),
    ];
    const text = lines.join('\n');

    try {
        await navigator.clipboard.writeText(text);
        setStatus('Diagnostics copied.');
    } catch {
        el.log.replaceChildren();
        for (const line of text.split('\n')) appendLog(line);
        setStatus('Clipboard blocked — diagnostics shown in the log.');
    }
}

// ------------------------------------------------------- service worker

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
        const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
        local.info('lifecycle', `service worker registered (${registration.scope})`);
    } catch (err) {
        local.warn('lifecycle', `service worker not registered: ${err?.message ?? err}`);
    }
}

// ------------------------------------------------------------------- wiring

function syncLabels() {
    el.densityVal.textContent = `${Number(el.density.value).toFixed(1).replace(/\.0$/, '')}%`;
    el.thicknessVal.textContent = `${el.thickness.value} px`;
}

function boot() {
    const previous = loadTrace();
    restoredTrace = previous;
    if (previous.length) {
        appendLog('--- previous session trace (restored; if you did not reload on purpose, '
            + 'the previous session was terminated) ---', 'warn');
        for (const line of previous) appendLog(line, 'dim');
        appendLog('--- end previous trace ---', 'warn');
    }
    trace = [];
    recordTrace('boot');

    // 1. An explicit ?ep= wins and is remembered.
    const ep = new URLSearchParams(location.search).get('ep');
    if (ep === 'wasm' || ep === 'webgpu') {
        savePreference(localStorage, ep);
        local.info('backend', `preference set to ${ep} from the URL`);
    }

    // 2. Finding an un-cleared attempt marker means the previous session died
    //    during a WebGPU render, so stop choosing it.
    if (hadWebgpuCrash(localStorage)) {
        savePreference(localStorage, 'wasm');
        local.warn(
            'backend',
            'previous session ended during a WebGPU render; switched to WASM. ' +
                'Append ?ep=webgpu to the URL to opt back in.'
        );
    }

    backendPreference = loadPreference(localStorage);

    worker = new Worker('./worker.js', { type: 'module' });
    worker.onmessage = handleWorkerMessage;
    worker.onerror = (event) => {
        appendLog(`worker failed: ${event.message}`, 'error');
        setState('error', 'worker failed to start');
    };
    const forceProvider = resolveForceProvider(backendPreference);
    worker.postMessage(forceProvider ? { type: 'init', forceProvider } : { type: 'init' });
    local.info('backend', `backend preference: ${backendPreference}`);

    // Ask whether photo mode is already cached so the UI does not demand a
    // download that has already happened. Existence check only.
    worker.postMessage({ type: 'prepare', route: 'photo', cachedOnly: true });
    local.info('lifecycle', 'worker booted');
}

el.file.addEventListener('change', () => onFileChosen(el.file.files?.[0]));
el.diagnostics.addEventListener('click', copyDiagnostics);
el.save.addEventListener('click', onSave);
el.routeFlat.addEventListener('click', () => toggleRoute('flat'));
el.routePhoto.addEventListener('click', () => toggleRoute('photo'));
el.downloadModel.addEventListener('click', () => {
    el.downloadModel.disabled = false;
    requestModelDownload();
});
el.paper.addEventListener('change', scheduleRender);
el.density.addEventListener('input', () => {
    syncLabels();
    scheduleRender();
});
el.thickness.addEventListener('input', () => {
    syncLabels();
    scheduleRender();
});
el.mask.addEventListener('change', scheduleRender);

el.density.value = String(PRINT.inkTarget.flat * 100);
el.thickness.value = String(PRINT.lineWidthPx);
syncControls();
syncLabels();
syncControls();
setState('idle');

boot();
void registerServiceWorker();
