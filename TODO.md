# TODO

Tracked work for the v3.0 rewrite described in `SPEC.md`. `SPEC.md` is the
source of truth for behaviour; this file tracks delivery order only.

Tag convention (parsed by `swd-progress-report`):

- `[B<n>]` — blocker: serial, on the critical path, unblocks later work. Ordered.
- `[L<n>]` — parallel lane: independent, can proceed alongside the blockers.
- `[note]` — parked: superseded or deferred, excluded from live-work percentage.

Regenerate the status board with:

```bash
python3 ~/.agents/skills/swd-progress-report/scripts/report.py --todo .
```

Closing an item means `- [x]` **and** a completion date in the text.

---

## Foundational

- [x] [B0] **Commit SPEC v3.0** — mobile-first rewrite, all v2.3 errors catalogued in Appendix A. (2026-12-14)
- [x] [B1] **Scaffold the repository** — `pipeline/`, `scripts/`, `test/fixtures/`, `.gitignore` (`vendor/`, `node_modules/`), `package.json` (`type: module`, `npm test`), and a `README.md` stating the offline / no-backend / PWA constraints. (2026-12-14) (§9.1)
- [x] [B2] **Lock files and vendoring script** — `models.lock.json` pins ORMBg uint8 to commit `034e2d8…`; `deps.lock.json` pins `onnxruntime-web` 1.31.1 to the `ort.webgpu.bundle.min.mjs` + `ort-wasm-simd-threaded.jsep.wasm` pair; `scripts/vendor-deps.mjs` fetches by pinned SHA and verifies `sha256` + byte length, atomically. Two findings: HF's `x-linked-etag` hash **matched the downloaded bytes**, and the `.bundle` build has **zero references** to its sibling `.mjs` glue, confirming the glue is inlined. Verified in four modes — clean `--check`, idempotent re-run, single-byte corruption at unchanged size (detected), wrong hash in the lock (refused) — plus `test/locks.test.mjs` linting the lock schemas. (2026-12-14) (§5)
- [x] [B3] **`pipeline/diagnostics.js`** — 512-entry ring buffer (`seq` survives wraparound), level and category filtering, timer and perf helpers, subscriber stream, `mergeLogs` for main-thread + Worker interleaving, `toText()` with environment and settings, `installGlobalCapture` and a `guard()` wrapper that turns a throwing handler into a logged error instead of a dead Worker. DOM-free: the global target is **passed in**, never referenced, so it unit-tests in Node and works on both threads. 20 tests. (2026-12-14) (§8)
- [x] [B4] **`worker.js` skeleton** — module worker, the full message protocol from §3.0 with `validateInbound` rejecting malformed messages by name and field, every handler wrapped so a throw becomes an `error` message rather than a dead worker, stages stubbed to emit `progress` and `log`, and a backend probe reporting provider + `shader-f16` with the *reason* for any WASM fallback. Logic lives in `pipeline/worker-runtime.js` (injectable `self`) so it tests in Node with a fake global; `worker.js` is a bootstrap. Also added `pipeline/constants.js` (SPEC §7 in code) and `probe.html`, a temporary smoke page to verify the backend on the phone. `log` now carries either one entry or a batch — SPEC §3.0 amended. (2026-12-14) (§2.1, §3.0, §7.4)

## Pure primitives (no DOM, no browser — unit-testable immediately)

- [x] [L1] **`pipeline/edt.js` + tests** — Felzenszwalb–Huttenlocher separable squared-distance passes. Verified *equal to brute force* on 150 random grids, plus diagonal exactness (distance 32 where a 3-4 chamfer gives 24), empty / all-set sentinels, and the signed-distance contract Stage 5 depends on (1-px line keeps exactly `W` rows). (2026-12-14) (§10.1)
- [x] [L1] **`pipeline/unionfind.js` + tests** — single `Int32Array`, negative-size-in-root, union by size, path halving; two-pass `labelComponents` with 4/8 connectivity. Tests assert the size invariant on every element, checkerboard divergence (8 components vs 1), corner-contact joins under 8-connectivity, and that sizes sum to the foreground count. (2026-12-14) (§10.1)
- [x] [L1] **`pipeline/colour.js` + tests** — 256-entry sRGB→linear LUT, OKLab, ΔE at `DELTA_E_SCALE = 100` (so the spec's merge threshold of 5 means 0.05 raw). Verified against Ottosson's reference values for all three primaries. (2026-12-14) (§3.4)
- [x] [L1] **Test runner wiring** — `npm test` → `node --test "test/*.test.mjs"`; a bare directory is resolved as a module path on Node 22, so the glob is required. 26 tests passing, importing the exact modules the Worker will import. (2026-12-14) (§10.1)

## Ingest

- [x] [B5] **`pipeline/stage1-ingest.js`** — white-fill composite before `drawImage` (so transparent PNG becomes paper, not black), unconditional `imageOrientation: 'from-image'`, downscale by *drawing* rather than `resizeWidth`, blob-size rejection before decode, bitmap released on both the success and the failure path. Platform (`decode`/`makeCanvas`) is injected, so the logic is tested with a recording double: it asserts the exact canvas call order. **Spec fix:** `MAX_INPUT_PIXELS` is a warning, not a rejection — 4032x3024 (every iPhone photo) is 12.19 MP, so a hard cap would refuse the user's entire camera roll. (2026-12-14) (§3.1, §7.1)
- [x] [B5] **Ingest fixtures** — EXIF-rotated JPEG (orientation 6), transparent PNG, 64×64 boundary case and a 4000×3200 (>12 MP) PNG now live in `test/fixtures/` and are checked by `test/fixtures.test.mjs`; the ingest *logic* stays covered by the recording platform double in `test/stage1.test.mjs`, and the browser path has been exercised on device. (2026-12-15) (§10.2)

## Print raster and export (no models required — validate the output path early)

- [x] [B6] **`pipeline/stage5-print.js` — framing** — Letter/A4, orientation follows source aspect, fit-and-center inside the safe margin, bilinear upsample into a `Uint8Array` `linePage` covering the fitted rect only. Tests cover four-sided margin containment across extreme aspects, centring, aspect preservation, and that the blit writes only inside the rect. (2026-12-14) (§3.5.1)
- [x] [B6] **`pipeline/stage5-print.js` — ink-coverage threshold** — 256-bin histogram over the fitted rect only; threshold search walks upward from ink. Tests: exact `T` on synthetic histograms, **monotone-rescale invariance** (halve the map, get an identical mask), margin exclusion, and an all-white map resolving to `unreachable` rather than flooding the page black. (2026-12-14) (§3.5.2)
- [x] [B7] **`pipeline/stage5-print.js` — stroke weighting** — uniform width via the distance transform, using the algebraic reduction `keep = distToInk <= (W-1)/2` rather than building a signed field: **one** EDT instead of two, halving the peak buffer. A second transform is computed only when `hollowThick` caps solid fills into outlines. Test: a 1-px line becomes exactly `W` rows, centred. (2026-12-14) (§3.5.3)
- [x] [B7] **`pipeline/stage5-print.js` — cleanup** — union-find pinhole fill (4-conn, 140 px) then speck removal (8-conn, `W²`). Two memory fixes: the relabel table is a `Map` not a third `Int32Array` (33.7 MB saved), and the paper pass uses the binary buffer's own 255/0 encoding as its mask instead of allocating one. SPEC §7.3 corrected: labelling needs two arrays, so the real peak is ≈ 85 MB, not 60. (2026-12-14) (§3.5.4, §7.3)
- [x] [B8] **`pipeline/stage6-export.js` — preview** — area-averaged downsample to the canvas's real device pixel size, transferred as `ImageBitmap`; `fitPreviewSize` treats the requested box as a bounding box and fits the page aspect inside it. (2026-12-14) (§3.6.1)
- [x] [B8] **`pipeline/stage6-export.js` — PNG writer** — hand-rolled 1-bit greyscale PNG: signature, `IHDR`, `pHYs` = 11811 px/m, `IDAT` via `CompressionStream('deflate')`, filter byte 0 per scanline, CRC-32. Tests parse the real output and round-trip the `IDAT`. (2026-12-14) (§3.6.2)

## PWA and deployment

- [x] [B9] **Service worker and cache manifest** — `sw.js` generated from `sw.template.js` by `scripts/gen-sw-manifest.mjs`, whose `--check` mode gates CI. Version is a **hash of every precached file's contents**, so any shell change busts the cache — a hand-maintained version string is the classic way to serve a zombie app. Two tiers: install-precache (shell + icons + the 0.12 MB ORT entry point) and first-fetch cache (29.5 MB wasm, 44 MB model), because a 74 MB download before activation is hostile on cellular. `scripts/pwa-assets.mjs` is the single definition of what is published, shared by the SW generator and the stager; runtime assets are derived from the lock files. Icons are generated by `scripts/gen-icons.mjs` through the project's own PNG encoder. `manifest.webmanifest` with `display: standalone`, `start_url`, theme colour. (2026-12-14) (§6, §9.1)
- [x] [B9] **Storage handling** — `pipeline/storage.js` (injectable `StorageManager`) requests `persist()` on the first file pick, since some browsers require a user gesture, and surfaces `estimate()` via `describeStorage()`. Copy states plainly that an installed PWA gets its own container, so the model is fetched once per container. Wired `persist()` to first pick rather than first model download because download is not implemented until B13. (2026-12-14) (§6)
- [x] [B10] **Deploy workflow and first device-reachable deploy** — Pages switched from `legacy` to `workflow` build type via the API, and `.github/workflows/deploy.yml` now publishes only what `scripts/pwa-assets.mjs` declares. Pipeline: unit tests → STATUS gate → vendored+hash-verified artifacts → `gen-sw-manifest --check` → `stage-site` → upload/deploy. Verified live: 11 publishable paths return 200 (including `vendor/ormbg-uint8.onnx` and the JSEP wasm) and 9 excluded paths return **404** (`SPEC.md`, `TODO.md`, `STATUS.md`, `probe.html`, `package.json`, `*.lock.json`, `scripts/`, `test/`, `sw.template.js`). Serving the new shell (`<title>Coloring Page Inator</title>`), SW version `da63c10b7fab`, 20 precached, 2 runtime. **Finding:** a byte-equality gate on the icon generator is impossible — deflate is implementation-dependent (160 bytes locally, 152 on the runner), so icons are committed binaries and `test/icons.test.mjs` validates them by decoding instead. (2026-12-14) (§6, §9.4)

## Flat route (first complete end-to-end page, zero model download)

- [x] [B11] **`pipeline/stage4-flat.js`** — OKLab, K-means++ (`K_0=8`, seeded, 1/10 strided subsample, 3 full passes with early exit, ΔE merge at 5 down to `kMin`), 3×3 mode filter, morphological open per label with nearest-surviving reassignment (multi-source BFS seeded in raster order), small-region merge, boundary extraction, σ≈1 blur. **Performance finding:** the first version scanned all 256 possible label values in the region-merge pass, ~800 M operations of pure waste at 2048×1536; scanning only labels actually present cut 1.60 s → 0.91 s. (2026-12-14) (§3.4)
- [x] [B11] **Flat-route tests** — K-means determinism for a fixed seed and difference across seeds, ΔE merge reducing K, `kMin` floor holding for a single-colour image, mode-filter isolated-pixel removal, 1-px seam deleted rather than reinforced, a thick region surviving the open, small-island absorption, blur preserving the mean, and end-to-end two-colour split outlined at the join. (2026-12-14) (§10.1)
- [x] [B11] **First end-to-end verification** — flat route verified on device with real images by the user ("works astonishingly well") and through the reference harness; wordmark legibility confirmed on the hockey-jerseys/moose-logo pairs after the `minRegionFrac` fix. (2026-12-15) (§10.3)

## Photo route (models)

- [x] [B12] **ORT integration** — `pipeline/ort-env.js` configures `env.wasm.wasmPaths` (the `.bundle` entry inlines its glue, so only the `.wasm` is fetched), pins `numThreads = 1` because GitHub Pages cannot send COOP/COEP, and forces `simd`. `providerList()` always ends in `wasm` — the WebGPU EP covers a subset of ops and falls back per node. ORT is loaded through a **dynamic** import from `worker.js` so a missing `vendor/` leaves the flat route working instead of killing the Worker. Also declares `segmenters.js` registry interpretation per model. (2026-12-14) (§9.3)
- [x] [B13] **`pipeline/segmenters.js` registry + model delivery** — `pipeline/segmenters.js` holds rows as frozen data (`id`, `repo`, `revision`, `file`, `dest`, `bytes`, `sha256`, `license`, `inputEdge`, `preprocess`, `outputActivation`); a test asserts every row matches `models.lock.json` exactly, so the registry and the pin cannot drift. `pipeline/model-store.js` fetches same-origin, streams for progress, writes to the Cache API, and **verifies length and sha256** before the model is accepted — a partial or corrupted download must never load silently. `download-model` emits `model-status` in 5% buckets. (2026-12-14) (§4.2, §5, §7.4)
- [x] [B14] **`pipeline/stage3-photo.js`** — per-model preprocessing (`unit` = x/255, `isnet` = (x−128)/256) driven by the registry row, `activate()` that applies a sigmoid only when the output falls outside [0,1], mask guard (non-finite / all-foreground / all-background → skip masking and log loudly), white composite `mask*photo + (1−mask)*255`, Informative Drawings at long edge 1024 with dims rounded up to ×32 (no square padding), and a border-ring polarity check that inverts a light-on-dark field. Wired into the runtime: sessions are created once and cached, the line model is delivered through the same verified path as the segmenter, and a missing model produces a clear error rather than a stub. (2026-12-14) (§3.3)
- [x] [B14] **Photo-route tests** — channel order and both preprocessing scales, `activate` on in-range and out-of-range (logit) fields and on non-finite values, all three mask-guard branches, resample bounds, white-composite extremes and matte upscaling, polarity detector in both directions, `roundUpToMultiple`/`fitLineDims` never upscaling, and both runners against a fake ORT whose output is **sized to the requested dims** (a fixed-size fake would have hidden the dimension bug it caught). (2026-12-14)

## UI (minimal, function over form)

- [x] [B15] **`app.js` shell** — picker narrowed to `image/jpeg,image/png,image/webp` (so iOS transcodes HEIC), status line, progress bar, preview canvas, Flat/Photo segmented control, line-density and line-width sliders, paper selector with orientation displayed rather than chosen, and Save/Share. Touch targets ≥44 px, no framework. Route switch resets density to that route's default (flat 4%, photo 7%). Slider input is debounced 150 ms — Stage 5 on an 8.4 M-pixel page is ~0.5 s, so coalescing beats queueing a render per input event. (2026-12-14) (§11.1)
- [x] [B15] **UI states** — `idle`, `decoding`, `rendering-flat`, `model-required`, `model-downloading`, `rendering-photo`, `slow-backend`, `done`, `error` (stage-named). Photo selected without a model shows the download cost and awaits it rather than rendering a stub or erroring. (2026-12-14) (§11.2)
- [x] [B15] **Share-first export** — protocol gained `export` → `export` carrying the PNG bytes transferred (not copied). `navigator.share({files})` primary with a `canShare` probe, `<a download>` fallback for desktop, and `AbortError` treated as "cancelled", not as a failure. Verified the emitted bytes carry a valid PNG signature; **the *Save Image* → Photos step still needs a device check**. (2026-12-14) (§3.6.2)

## Dev harness

- [ ] [B16] **`dev.html` / `dev.js` comparison harness** — separate entry, never deployed, never referenced by `index.html`. Compares full end-to-end output (mask, line drawing, print raster) per model plus a no-segmentation control, with per-stage timing and peak memory. Sequential load → run → dispose, because six candidates resident is ~230 MB and a tab kill. (§12)
- [x] [L2] **Model evaluation run (offline, `onnxruntime-node`)** — all six candidates on the four photo reference images (models in `/tmp/model-eval`, not committed).
  - `ormbg-uint8`, `ormbg-fp16`, `ormbg-fp32` produce **identical masks** (pairwise IoU 1.00) — quantisation costs nothing.
  - CPU ms/image: ormbg-fp32 376–429, ormbg-fp16 496–683, ormbg-uint8 936–1003 (dequantisation overhead), birefnet-lite-fp16 6582–7690 (114.5 MB, IoU 0.90 vs ORMBg), modnet-uint8 272–426 (IoU 0.65; fragments on cats — human-only), u2netp-fp32 113–398 (IoU 0.51).
  - ORMBg (human-trained) generalises to cats: clean silhouette on `cat_in_kitchen`; MODNet does not; U2Netp poor. **No car photo in the reference set** — unverified there.
  - **Decision: keep `ormbg-uint8`** — same mask as fp32 at half the download of fp16; BiRefNet_lite is 2.5× larger and ~10× slower for no mask gain. (2026-12-15)
- [ ] [L2] **WebGPU fp16 experiment on device** — WebGPU terminated the tab on `ormbg-uint8`; try `ormbg-fp16` with `?ep=webgpu`. If fp16 runs, the crash is quantised-op related and WebGPU is recoverable. Blocked on device access. (2026-12-15)

## Output tuning (reference comparison)

- [x] [L6] **Reference comparison harness** — `scripts/compare.mjs` runs the real pipeline offline (dev-only `sharp` + `onnxruntime-node`) over `test-images/<pair>/{input,expected}.png`, normalises the expected image into our page geometry (fit + 75 px margin), and reports ink coverage, stroke width via EDT, and chamfer distance both ways, writing side-by-side + overlay strips. `test-images/` is gitignored. (2026-12-15)
- [x] [L6] **Polarity detection fix** — `polarityInverted` compared a border ring against the overall mean; the cat meme has text across the top edge, so it was judged inverted and rendered 63% ink instead of ~5%. Now compares the overall mean against 0.5; test covers border-content input. (2026-12-15)
- [x] [L6] **Unmasked photo default** — masking is optional and off by default (`render.mask`, photo-only checkbox; toggling rebuilds the photo line map). Reference outputs draw the whole scene; masked expected→ours chamfer was ~100 vs 3–14 unmasked on all four photo pairs. (2026-12-15)
- [x] [L6] **Photo coverage and width defaults** — ink target 0.07→0.04, photo line width 5→4 px (`PRINT.photoLineWidthPx`). Coverage now within ~1.3 pt of reference on all four photo pairs. (2026-12-15)
- [x] [L6] **Flat detail retention** — `minRegionFrac` 0.002→0.0002 (at 480×675, 0.002 is 648 px and erased every jersey stripe/logo) and `k0` 8→14. hockey-jerseys expected→ours chamfer 9.5→3.7, moose 3.4→1.3. (2026-12-15)
- [x] [L6] **Photo recall of faint background detail** — fixed by **local contrast normalisation** of the line map (`ink / (localMean + 0.02)`, radius 2% of long edge) before the coverage threshold. Average chamfer sum 11.2 → 8.2 across the four photo pairs; per pair expected→ours: basketball 3.1→1.9, cat_in_kitchen 5.9→4.6, cat_meme 8.0→4.2, hockey_player 13.7→6.4. Coverage now slightly over target (5.7–7.2% vs expected 3.7–6.4%). (2026-12-15)
- [x] [L6] **Flat line weight and thin-stroke survival** — fixed the survival side by bilinearly upscaling sources to a 1024-px minimum long edge before quantising; hockey_jerseys expected→ours chamfer 3.7→1.9, hit 75→88%. Thickness sweep (3–6 px) changes chamfer <0.3 so flat line width stays at 5 px — the residual width metric difference against the generative reference is not a real defect. (2026-12-15)
- [x] [L6] **Stroke smoothing / line quality** — **tested, not adopted.** Blurring the line map before threshold reduces coverage and raises chamfer (hockey_player sum 16.1 → 17.8 at radius 1, 24.4 at radius 3); a 3×3 majority filter on the final binary is neutral (sum 4.6 → 4.6). EDT-based reweighting already rounds joins; the residual difference to the reference strokes is the generative redraw, not a smoothing gap. (2026-12-15)

## Testing and acceptance

- [x] [L3] **Backend verified on the target device** — WebGPU with `shader-f16` reported by the probe in Vivaldi, Safari, and the Safari **installed PWA** on iPhone 13 Pro Max / iOS 27.0.1. Retires the premise SPEC §1/§3 depends on, including the installed-PWA case, which is the one most likely to have differed. (2026-12-14) (§2.2, §9.3)
- [x] [L3] **Fixture set** — the 11 synthetic inputs in §10.2 (`test/fixtures/`: transparent PNG, EXIF-rotated JPEG with orientation 6, 4:3 landscape, portrait subject, logo with wordmark, logo with gradient, cat texture, low-contrast car, 1-px grid, solid black block, 64×64). Procedurally generated by `scripts/gen-fixtures.mjs`, not scraped, so licences stay clean; `test/fixtures.test.mjs` reads the PNG/EXIF headers with no external deps to assert geometry, the alpha channel and the orientation tag. (2026-12-15)
- [x] [L4] **STATUS.md staleness gate** — `scripts/report.py` vendored from the skill (no remote to clone from), `scripts/install-hooks.sh` installing a pre-commit `--check`, and `.github/workflows/status-check.yml` running the same gate in CI. Generated-after-commit was replaced by this: it never dirties the tree. (2026-12-14)
- [x] [L4] **Model drift workflow** — `scripts/check-model-updates.mjs` compares each pinned SHA in `models.lock.json` with the repo's current `main` head; never mutates the lock (asserted by test). `.github/workflows/model-drift.yml` runs weekly + on demand, opens a single labelled issue when drift is found and skips if one is already open. 4 tests. (2026-12-15) (§5.4)
- [ ] [B17] **Device acceptance** — iPhone 13 Pro Max / iOS 27.0.1, Safari-installed PWA over HTTPS, WebGPU active: one page each from a person photo, a car, a cat, and a wordmark logo, each saved via *Save Image* into Photos and printed from Photos. Then the six criteria in §10.3, including the no-network-after-install check and the kill-mid-run relaunch check.

## Housekeeping

- [x] [L5] **Configure git identity** — repo-local `user.name`/`user.email` set to match the existing history, so commits no longer need a one-off `-c`. (2026-12-15)
- [x] [L5] **Retire the v2.4 implementation** — `app.js`/`index.html` had already been replaced by the v3 shell; deleted `models/teed.onnx` and the superseded `probe.html`. `models/line-drawings.onnx` is retained: it is the Informative Drawings artifact the spec pins. (2026-12-15)
- [x] [L5] **`README.md`** — what the app is, the offline / no-backend constraint, the Safari-only iOS install path, `npm test`, `scripts/report.py`, and the per-clone `scripts/install-hooks.sh` step. (2026-12-14)

## Parked

- [ ] [note] PDF export (true paper-size page, 1-bit image XObject) — the better long-term print path, but the user's actual workflow is Save-to-Photos, so PNG covers v1. Revisit if Photos-app printing proves lossy.
- [ ] [note] SVG / vector export via `imagetracerjs` (Public Domain) — deferred; `potrace-wasm` is GPL-2.0 and remains permanently excluded.
- [ ] [note] Auto photo/flat classifier — deliberately deleted in v3.0. Both routes are computed and the user chooses. Only revisit if the two-up UI proves annoying in daily use.
- [ ] [note] Higher photo-route resolution (`PHOTO_LINE_EDGE` > 1024) — the spec keeps this a parameter rather than a constant, to be raised only after measuring Informative Drawings at 1536–2048 on the A15.
