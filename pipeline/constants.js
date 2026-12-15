/**
 * Every tuning constant in one place, mirroring SPEC.md §7.
 *
 * If a number appears in pipeline code and it is not defined here, that is a
 * bug: the spec is the source of truth for values, and two call sites
 * disagreeing about a threshold is exactly the class of defect this file
 * exists to prevent.
 */

/** SPEC §7.1 — ingest and route sizing. */
export const INGEST = Object.freeze({
    /**
     * Pre-decode rejection only. This guards against handing a pathological
     * blob to the decoder, not against big photographs.
     */
    maxBlobBytes: 40 * 1024 * 1024,

    /**
     * SPEC §7.1 labels this a "hostile-input guard", but §3.1 is explicit that
     * an image over this size is still decoded and then downscaled — the cap
     * is enforced by the canvas size. That distinction matters: an iPhone
     * photo is 4032x3024 = 12,192,768 px, i.e. just *over* 12 M. Treating this
     * as a hard rejection would refuse every iPhone photo. It is a warning.
     */
    maxInputPixels: 12_000_000,

    minInputEdge: 64,
    maxEdge: 2048,
});

/** SPEC §7.2 — print rasterisation. */
export const PRINT = Object.freeze({
    dpi: 300,
    /** 300 dpi expressed in pixels per metre, for the PNG pHYs chunk. */
    physPxPerMetre: 11811,
    /** 0.25 in at 300 dpi. Printers cannot reach the paper edge. */
    safeMarginPx: 75,

    /** Page dimensions in pixels, portrait. Landscape swaps w/h. */
    paper: Object.freeze({
        letter: Object.freeze({ w: 2550, h: 3300, label: 'US Letter', inches: [8.5, 11] }),
        a4: Object.freeze({ w: 2480, h: 3508, label: 'A4', inches: [8.2677, 11.6929] }),
    }),

    /**
     * Ink-coverage targets, not thresholds (SPEC §3.5.2). The flat route is far
     * lower because its ink *is* the region boundaries.
     */
    inkTarget: Object.freeze({ flat: 0.04, photo: 0.04 }),
    inkTargetRange: Object.freeze({ flat: [0.015, 0.08], photo: [0.02, 0.10] }),

    /** SPEC §7.2 — 1-1.7 pt at 300 dpi, the conventional coloring-book range. */
    lineWidthPx: 5,
    /** Photo strokes default thinner than flat: the extraction's lines are
     *  already 2-3 px wide before weighting. */
    photoLineWidthPx: 4,
    lineWidthRange: [3, 8],
    hollowThick: false,

    /** 140 px is 1 mm^2 at 300 dpi. */
    pinholeAreaPx: 140,
});

/** SPEC §7.2 — flat route. */
export const FLAT = Object.freeze({
    maxEdge: 2048,
    /**
     * Small sources are upscaled to at least this long edge before quantising.
     * Morphological open / mode filter are 3x3 and erase structures only a few
     * pixels wide; at 480x675 the jersey stripes did not survive. Chosen from
     * the reference harness: 480x675 -> 1024 long edge improved expected->ours
     * chamfer on hockey_jerseys from 3.7 to 2.0.
     */
    minLongEdge: 1024,
    k0: 14,
    kMin: 3,
    subsample: 0.1,
    passes: 3,
    deltaE: 5,
    seed: 0x5eed,
    modeFilter: 3,
    fringeOpenRadius: 1,
    minRegionFrac: 0.0002,
});

/** SPEC §7.2 — photo route. */
export const PHOTO = Object.freeze({
    segEdge: 1024,
    lineEdge: 1024,
    /**
     * Local contrast normalisation of the line map before the coverage
     * threshold. Faint background responses (crowd, floor grain, distant
     * mountains) are 5-10x weaker than foreground lines, so a global threshold
     * drops them. Dividing inkness by its local mean (radius = 2% of the long
     * edge) lifts them back. Measured on the reference set: average chamfer sum
     * 11.2 -> 8.2 across the four photo pairs.
     */
    localNormRadiusFrac: 0.02,
    localNormEps: 0.02,
    matteBilateral: true,
    matteBilateralRadius: 3,
    /** Dimensions are rounded up to this multiple; the model needs no square pad. */
    dimMultiple: 32,
    inferSoftBudgetMs: 15_000,
});

/** SPEC §8 — diagnostics. */
export const DIAGNOSTICS = Object.freeze({
    capacity: 512,
});
