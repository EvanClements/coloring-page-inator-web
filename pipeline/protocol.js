/**
 * Worker/main-thread message protocol (SPEC §3.0).
 *
 * Validation lives here rather than in the Worker so that a malformed message
 * produces a named `ProtocolError` with the offending field, instead of a
 * TypeError a hundred lines into a stage. Everything crosses a structured-clone
 * boundary, so nothing may be assumed about its shape.
 *
 * DOM-free.
 */
import { PRINT } from './constants.js';

/** Main -> Worker. */
export const IN = Object.freeze({
    INIT: 'init',
    INGEST: 'ingest',
    RENDER: 'render',
    DOWNLOAD_MODEL: 'download-model',
    PREPARE: 'prepare',
    DIAGNOSTICS: 'diagnostics',
    EXPORT: 'export',
    COMPARE: 'compare',
});

/** Worker -> Main. */
export const OUT = Object.freeze({
    LOG: 'log',
    PROGRESS: 'progress',
    BACKEND: 'backend',
    MODEL_STATUS: 'model-status',
    RESULT: 'result',
    EXPORT: 'export',
    ERROR: 'error',
});

export const ROUTES = Object.freeze(['flat', 'photo']);
export const PAPERS = Object.freeze(Object.keys(PRINT.paper));
export const ORIENTATIONS = Object.freeze(['auto', 'portrait', 'landscape']);
export const MODEL_STATES = Object.freeze(['absent', 'downloading', 'ready', 'error']);

export class ProtocolError extends Error {
    constructor(message, { type, field } = {}) {
        super(message);
        this.name = 'ProtocolError';
        this.type = type;
        this.field = field;
    }
}

function fail(message, type, field) {
    throw new ProtocolError(message, { type, field });
}

function requireEnum(value, allowed, field, type) {
    if (!allowed.includes(value)) {
        fail(`${field} must be one of ${allowed.join(', ')}, got ${JSON.stringify(value)}`, type, field);
    }
    return value;
}

function optionalInt(value, field, type, { min, max } = {}) {
    if (value === undefined || value === null) return undefined;
    if (!Number.isInteger(value)) {
        fail(`${field} must be an integer, got ${JSON.stringify(value)}`, type, field);
    }
    if (min !== undefined && value < min) fail(`${field} must be >= ${min}, got ${value}`, type, field);
    if (max !== undefined && value > max) fail(`${field} must be <= ${max}, got ${value}`, type, field);
    return value;
}

function optionalNumber(value, field, type, { min, max } = {}) {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`${field} must be a finite number, got ${JSON.stringify(value)}`, type, field);
    }
    if (min !== undefined && value < min) fail(`${field} must be >= ${min}, got ${value}`, type, field);
    if (max !== undefined && value > max) fail(`${field} must be <= ${max}, got ${value}`, type, field);
    return value;
}

/**
 * Validate and normalise an inbound message.
 *
 * @param {unknown} raw
 * @returns {{type: string, [key: string]: any}} a normalised copy; defaults filled in
 * @throws {ProtocolError}
 */
export function validateInbound(raw) {
    if (!raw || typeof raw !== 'object') {
        fail('message must be an object', undefined, undefined);
    }
    const { type } = raw;
    if (typeof type !== 'string') fail('message.type must be a string', undefined, 'type');

    switch (type) {
        case IN.INIT: {
            // `?ep=wasm` forces the CPU provider: a crash inside the WebGPU EP is
            // otherwise indistinguishable from a memory kill.
            if (raw.forceProvider === undefined) return { type };
            return {
                type,
                forceProvider: requireEnum(raw.forceProvider, ['wasm', 'webgpu'], 'forceProvider', type),
            };
        }

        case IN.DIAGNOSTICS:
        case IN.EXPORT:
            return { type };

        case IN.PREPARE: {
            // Only the photo route needs assets; accept it explicitly so a typo
            // is rejected rather than silently preparing the wrong thing.
            const route = requireEnum(raw.route ?? 'photo', ['photo'], 'route', type);
            if (raw.cachedOnly !== undefined && typeof raw.cachedOnly !== 'boolean') {
                fail('prepare.cachedOnly must be a boolean', type, 'cachedOnly');
            }
            return { type, route, cachedOnly: raw.cachedOnly === true };
        }

        case IN.INGEST: {
            const { blob } = raw;
            if (!blob || typeof blob !== 'object') {
                fail('ingest.blob is required', type, 'blob');
            }
            if (typeof blob.size !== 'number' || !Number.isFinite(blob.size) || blob.size <= 0) {
                fail('ingest.blob must look like a Blob with a positive size', type, 'blob');
            }
            return { type, blob };
        }

        case IN.RENDER: {
            const route = requireEnum(raw.route ?? 'flat', ROUTES, 'route', type);
            const paper = requireEnum(raw.paper ?? 'letter', PAPERS, 'paper', type);
            const orientation = requireEnum(
                raw.orientation ?? 'auto',
                ORIENTATIONS,
                'orientation',
                type
            );
            const density = optionalNumber(raw.density, 'density', type, { min: 0.001, max: 0.5 });
            const thickness = optionalNumber(raw.thickness, 'thickness', type, {
                min: PRINT.lineWidthRange[0],
                max: PRINT.lineWidthRange[1],
            });
            // Preview geometry comes from the main thread: only it knows the
            // canvas's real device-pixel size (SPEC §3.6.1).
            const previewW = optionalInt(raw.previewW, 'previewW', type, { min: 1, max: 8192 });
            const previewH = optionalInt(raw.previewH, 'previewH', type, { min: 1, max: 8192 });
            if ((previewW === undefined) !== (previewH === undefined)) {
                fail('previewW and previewH must be supplied together', type, 'previewW');
            }

            if (raw.mask !== undefined && typeof raw.mask !== 'boolean') {
                fail('render.mask must be a boolean', type, 'mask');
            }

            const defaultThickness = route === 'photo' ? PRINT.photoLineWidthPx : PRINT.lineWidthPx;

            return {
                type,
                route,
                paper,
                orientation,
                density: density ?? PRINT.inkTarget[route],
                thickness: thickness ?? defaultThickness,
                // Masking is OPTIONAL and off by default. Reference outputs
                // (Nano Banana) draw the whole scene; masking removes the
                // background and scored much worse against them.
                mask: raw.mask === true,
                previewW,
                previewH,
            };
        }

        case IN.DOWNLOAD_MODEL: {
            if (typeof raw.id !== 'string' || raw.id.length === 0) {
                fail('download-model.id must be a non-empty string', type, 'id');
            }
            return { type, id: raw.id };
        }

        case IN.COMPARE: {
            if (!Array.isArray(raw.models) || raw.models.length === 0) {
                fail('compare.models must be a non-empty array of ids', type, 'models');
            }
            for (const id of raw.models) {
                if (typeof id !== 'string' || id.length === 0) {
                    fail('compare.models must contain non-empty id strings', type, 'models');
                }
            }
            return { type, models: [...raw.models], settings: raw.settings ?? {} };
        }

        default:
            fail(
                `unknown message type ${JSON.stringify(type)}; expected one of ${Object.values(IN).join(', ')}`,
                type,
                'type'
            );
    }
}

/**
 * Route defaults resolved for a given route, so callers never need to know the
 * per-route ink target.
 */
export function defaultsFor(route) {
    return {
        density: PRINT.inkTarget[route],
        thickness: route === 'photo' ? PRINT.photoLineWidthPx : PRINT.lineWidthPx,
    };
}
