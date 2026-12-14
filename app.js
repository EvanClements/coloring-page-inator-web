/**
 * App shell.
 *
 * Deliberately minimal (SPEC §11): function over form. It wires the Worker,
 * surfaces diagnostics, and registers the service worker. Route controls and
 * the density/thickness sliders arrive with the stages that can honour them.
 *
 * This module owns every DOM access. The pipeline modules stay pure.
 */
import { createLog, mergeLogs, formatEntry, envSnapshot } from './pipeline/diagnostics.js';
import { requestPersistence, storageEstimate, describeStorage } from './pipeline/storage.js';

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
};

const local = createLog({ capacity: 512 });

/** Worker log lines, mirrored here so one copy button exports both sides. */
let workerEntries = [];
const WORKER_LOG_CAP = 512;

let worker = null;
let initialized = false;
let persistenceAsked = false;

// ---------------------------------------------------------------- rendering

function appendLog(text, cls = '') {
    const line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = text;
    el.log.appendChild(line);
    // Keep the DOM bounded: the ring buffer is the record, this is the view.
    while (el.log.childElementCount > WORKER_LOG_CAP) el.log.firstElementChild.remove();
    el.log.scrollTop = el.log.scrollHeight;
}

function setStatus(text) {
    el.status.textContent = text;
}

function setProgress(pct) {
    if (pct === null) {
        el.progress.hidden = true;
        return;
    }
    el.progress.hidden = false;
    el.progress.value = Math.max(0, Math.min(100, pct));
}

// ------------------------------------------------------------------ worker

function handleWorkerMessage(event) {
    const msg = event.data;

    switch (msg.type) {
        case 'backend':
            el.backend.textContent = `${msg.provider}${msg.f16 ? ' + f16' : ''}`;
            el.backend.className = msg.provider;
            break;

        case 'progress':
            setProgress(msg.pct);
            setStatus(`${msg.stage}… ${msg.pct}%`);
            if (msg.stage === 'ingest' && msg.pct >= 100) {
                setProgress(null);
                requestRender();
            }
            break;

        case 'log':
            if (msg.batch) {
                workerEntries = msg.entries ?? [];
                el.log.replaceChildren();
                for (const entry of workerEntries) {
                    appendLog(formatEntry(entry), levelClass(entry.level));
                }
            } else {
                const entry = { ...msg };
                delete entry.type;
                workerEntries.push(entry);
                if (workerEntries.length > WORKER_LOG_CAP) workerEntries.shift();
                appendLog(formatEntry(entry), levelClass(entry.level));
            }
            break;

        case 'model-status':
            appendLog(`${msg.state}${msg.total ? ` ${describeStorage(null, msg)}` : ''}`);
            break;

        case 'result':
            showResult(msg);
            break;

        case 'error':
            appendLog(`ERROR [${msg.stage}] ${msg.message}`, 'error');
            setStatus(`Error: ${msg.message}`);
            setProgress(null);
            break;

        default:
            appendLog(JSON.stringify(msg), 'dim');
    }
}

function levelClass(level) {
    return level === 'error' ? 'error' : level === 'warn' ? 'warn' : level === 'debug' ? 'dim' : '';
}

/**
 * Ask for a render of the selected route at the preview canvas's device-pixel
 * box. The worker fits the page aspect inside that box, so the canvas is never
 * squashed.
 */
function requestRender(route = 'flat') {
    const dpr = window.devicePixelRatio || 1;
    const boxW = Math.round(Math.min(window.innerWidth, 900) * dpr);
    const boxH = Math.round(Math.max(320, window.innerHeight * 0.8) * dpr);
    worker.postMessage({ type: 'render', route, previewW: boxW, previewH: boxH });
}

function showResult(msg) {
    const meta = msg.meta ?? {};

    if (msg.previewBitmap) {
        const bmp = msg.previewBitmap;
        el.preview.width = bmp.width;
        el.preview.height = bmp.height;
        el.preview.getContext('2d').drawImage(bmp, 0, 0);
        el.preview.hidden = false;
        bmp.close?.();
        el.previewNote.textContent =
            `${meta.page?.w}×${meta.page?.h} ${meta.paper ?? ''} ${meta.orientation ?? ''} ` +
            `· ink ${(meta.coverage * 100).toFixed(1)}%`;
        setStatus('Rendered.');
    } else if (meta.stub) {
        el.previewNote.textContent = `No preview yet: ${meta.reason ?? 'stage not implemented'}.`;
        setStatus('Ingest complete; rendering arrives with the flat route.');
    } else {
        el.previewNote.textContent = 'Preview pending.';
    }

    setProgress(null);
}

function boot() {
    worker = new Worker('./worker.js', { type: 'module' });
    worker.onmessage = handleWorkerMessage;
    worker.onerror = (event) => {
        appendLog(`worker failed: ${event.message}`, 'error');
        setStatus('Worker failed to start.');
    };
    worker.postMessage({ type: 'init' });
    initialized = true;
    local.info('lifecycle', 'worker booted');
}

// ------------------------------------------------------------------- input

async function onFileChosen(file) {
    if (!file) return;

    if (!persistenceAsked) {
        persistenceAsked = true;
        // Must be reached from a user gesture in some browsers, which is why
        // this lives here rather than at startup.
        const persisted = await requestPersistence(navigator.storage);
        const estimate = await storageEstimate(navigator.storage);
        local.info('lifecycle', `storage persist=${persisted} ${describeStorage(estimate)}`);
    }

    el.preview.hidden = true;
    el.previewNote.textContent = 'Ingesting…';
    setStatus('Reading image…');
    setProgress(0);
    appendLog(`ingest ${file.name} (${(file.size / 1e6).toFixed(2)} MB)`, 'dim');

    worker.postMessage({ type: 'ingest', blob: file });
}

// ------------------------------------------------------------ diagnostics

async function copyDiagnostics() {
    const merged = mergeLogs(workerEntries, local.entries());
    const env = envSnapshot(window);
    const lines = [
        'coloring-page-inator-web — diagnostics',
        `generated: ${new Date().toISOString()}`,
        ...Object.entries(env).map(([k, v]) => `${k}: ${v === undefined ? '-' : String(v)}`),
        `entries: ${merged.length}`,
        '',
        ...merged.map(formatEntry),
    ];
    const text = lines.join('\n');

    try {
        await navigator.clipboard.writeText(text);
        setStatus('Diagnostics copied.');
    } catch {
        // Clipboard can be denied; fall back to a selectable panel.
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
        // Expected before sw.js is generated, or on an insecure origin.
        local.warn('lifecycle', `service worker not registered: ${err?.message ?? err}`);
    }
}

// ------------------------------------------------------------------- start

el.file.addEventListener('change', () => onFileChosen(el.file.files?.[0]));
el.diagnostics.addEventListener('click', copyDiagnostics);

setStatus('Starting worker…');
boot();
void registerServiceWorker();
