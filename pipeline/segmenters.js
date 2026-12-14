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


/**
 * The line extractor (Informative Drawings, MIT). Unlike the segmenter it is
 * committed in the repository rather than fetched from a Hub, so it has no
 * repo/revision pin — its integrity is pinned by size + sha256 in
 * models.lock.json's `bundled` section.
 *
 * Input is fully dynamic `[batch,3,H,W]`, so there is no fixed input edge and
 * no square padding: dimensions are rounded up to a multiple of 32 instead.
 */
export const LINE_MODEL = Object.freeze({
    id: 'informative-drawings',
    path: 'models/line-drawings.onnx',
    bytes: 17193338,
    sha256: '1fef40b8f7126d827e30fbebccf95ae9b0b391795df926bf9366a821bad4f498',
    license: 'MIT',
    preprocess: 'unit',
    outputActivation: 'sigmoid',
});
