/**
 * Segmenter registry (SPEC §4.2).
 *
 * The registry is data, never a call site: swapping a model is a one-row change,
 * and the comparison harness can drive several rows from the same table.
 *
 * Every row must agree with `models.lock.json`, which says what is fetched and
 * hash-verified. `test/segmenters.test.mjs` asserts the two cannot drift.
 *
 * Only v1's segmenter is listed. Harness-only candidates (ormbg-fp16,
 * birefnet-lite-fp16, modnet-uint8, u2netp-fp32) arrive with the harness at B16 —
 * adding a row without a pinned hash would break the lock check.
 *
 * `preprocess` is deliberately explicit: ORMBg is `x/255` with no mean/std,
 * whereas IS-Net is `(x-128)/256`. Getting this wrong produces a plausible but
 * wrong mask, which is far harder to notice than a crash.
 *
 * DOM-free.
 */

/** @typedef {'unit'|'isnet'} Preprocess */

export const SEGMENTERS = Object.freeze([
    Object.freeze({
        id: 'ormbg-uint8',
        repo: 'onnx-community/ormbg-ONNX',
        revision: '034e2d884afbab897e10e78fc5bb566b29533fd6',
        file: 'onnx/model_uint8.onnx',
        dest: 'models/ormbg-uint8.onnx',
        bytes: 44315205,
        sha256: 'ffbcae62a7b675d616e64cb392ee028786c4cf74f83596590fba13733ef00171',
        license: 'Apache-2.0',
        inputEdge: 1024,
        preprocess: 'unit',
        outputActivation: 'sigmoid',
        domain: 'general',
    }),
]);

export const DEFAULT_SEGMENTER_ID = 'ormbg-uint8';

export function getSegmenter(id) {
    const found = SEGMENTERS.find((s) => s.id === id);
    if (!found) {
        throw new RangeError(
            `unknown segmenter '${id}'; available: ${SEGMENTERS.map((s) => s.id).join(', ')}`
        );
    }
    return found;
}

/** Same-origin URL for a staged model, relative to the app root. */
export function modelUrl(row, baseUrl = './') {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    return `${base}vendor/${row.dest}`;
}

/** Is this a permissively-licensed row? SPEC §1.5 forbids GPL/AGPL/non-commercial. */
export function isPermissive(license) {
    return typeof license === 'string' && !/^(a?gpl|.*nc|non-?commercial)/i.test(license.trim());
}
