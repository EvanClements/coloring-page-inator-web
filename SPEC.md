# Technical Specification: Coloring Page Generator (Web, Mobile-First)

**Version:** 3.0
**Supersedes:** v2.3 (which described an architecture the codebase never reached, and contained several verified factual errors — see Appendix A)
**Environment:** Modern mobile browser (Web Worker + WebGPU, WASM fallback)
**Target Output:** Print-ready coloring pages — US Letter 2550×3300 @ 300 DPI, A4 2480×3508 @ 300 DPI
**Delivery:** Installable PWA, offline after first load, no backend

This document is the **source of truth** for all behaviour except visual design. The UI section (§11) is deliberately minimal: structure is specified, styling is not. Every constant referenced in prose appears in §7.

---

## 1. Purpose, Users, Scope

### 1.1 Primary user

A single user on a phone, generating coloring pages from images found or photographed on that device, saving the result to Photos, and printing from there. Secondary goal: publish the same app publicly without a rewrite.

### 1.2 Input classes actually expected

Sports-player photographs, car photographs, cat photographs, television characters, and flat logos. This mix is why **both** rendering routes exist, and why the flat route is not optional.

### 1.3 v1 scope

In scope: ingest, two rendering routes, print-resolution rasterisation, PNG export via the native share sheet, an installable offline PWA, in-app diagnostics, a dev-only model comparison harness, and Node-level unit tests over the pure stages.

### 1.4 Explicit non-goals for v1

- No vector/SVG/PDF export. (PDF is the natural next addition; not v1.)
- No batch/multi-image processing.
- No server, accounts, telemetry, or upload path — ever.
- No AI upscaling, no colour rendering (output is black on white only).
- No desktop-specific UI work beyond "it also opens in a desktop browser".

### 1.5 Licensing posture

Every code and model artifact must be permissively licensed for redistribution. **No GPL, no AGPL, no non-commercial clauses.** See §4. This is a hard constraint, not a preference: the app is distributed as source to the browser.

---

## 2. Architecture & Core Principles

### 2.1 Threading

All pixel work runs in **one long-lived dedicated Worker** (`type: "module"`). The main thread only handles DOM, the file picker, and the share sheet.

Rationale: model initialisation is expensive and must not be repeated; keeping one Worker alive lets slider changes reuse resident buffers and ONNX sessions. The Worker is the *only* place `onnxruntime-web` is imported.

### 2.2 Execution providers

- **WASM is the default.** Not by preference — by measurement. On the reference device (iPhone 13 Pro Max, iOS 27.0.1, Safari, WebGPU + `shader-f16` present) the WebGPU execution provider **terminated the tab** during a photo render, with no catchable error; the WASM provider completed the same render. A first-run crash is a far worse experience than a slower first run.
- **WebGPU is opt-in** via `?ep=webgpu` (persisted). Opting in without an adapter falls back to WASM with a reason.
- **Crash-loop protection.** Before a WebGPU-backed render a marker is written to `localStorage` and cleared when a result comes back. Finding it at boot means the previous session died during that render, so the preference is automatically forced back to WASM and the log says why.
- **WebGPU entry point, when used.** Requires importing the WebGPU bundle and the asyncify wasm + glue it actually loads (§9.3). Importing the default bundle silently yields no WebGPU provider.
- `ort.env.wasm.proxy` **must not** be used: it is incompatible with the WebGPU provider (GPU buffers are not transferable). The app owns its own Worker, which is the supported pattern.
- Threaded WASM SIMD requires `crossOriginIsolated` (COOP/COEP response headers). Optional: single-threaded WASM works without them. The host SHOULD send the headers; the app MUST work without them.

### 2.3 Canonical image format

`lineMap` is always `Float32Array`, **255 = paper (white)**, **0 = ink (black)**, one value per pixel, row-major, index `y * w + x`. Both routes emit this format. Every downstream stage assumes it.

### 2.4 Zero heavy dependencies

No OpenCV.js. No Transformers.js (we call `onnxruntime-web` directly — the pipeline has no need for its abstractions, and pinning one library is simpler than pinning two). All CV operations — Sobel-free edge work, Otsu-free thresholding, morphology, K-means, connected components, Euclidean distance transform — are typed-array JavaScript.

### 2.5 Pure-stage rule

Everything under `pipeline/` is **DOM-free and Worker-free**: typed arrays in, typed arrays out, no `window`, no `document`, no `postMessage`, no `fetch`. This is what makes the stages unit-testable in Node (§10) and what lets the dev harness reuse them verbatim.

### 2.6 Determinism

Pixel-identical output is guaranteed for a given route, given backend, and given settings. WebGPU and WASM may differ slightly. Determinism **within** a backend is required and is protected by the tests in §10.

Model weights are pinned by commit SHA and content hash (§5). They are never updated automatically, because a weight change silently alters the output of every page previously generated.

### 2.7 Memory discipline

Reusable typed-array pools. Buffers are freed (or reused for a later-incompatible purpose) at the earliest point their lifetime ends. Peak budget: **≤ 95 MB** during Stage 5, **≤ 140 MB** including model weights, on the 6 GB reference device. Per-stage accounting is in §7.3.

---

## 3. Pipeline

Stages run in order. Stage 2 is a *presentation* decision, not a classifier — see §2.5 of the change log and §3.2.

### 3.0 Worker message protocol

Main → Worker:

| Message | Payload | Effect |
| :--- | :--- | :--- |
| `init` | — | Import ORT, probe backend, restore cached sessions |
| `ingest` | `{ blob }` | Stage 1. Discards all prior state |
| `render` | `{ route, density, thickness, paper, orientation, previewW?, previewH? }` | Stages 3–6 for the selected route, or Stage 5–6 only if the line map is already computed. `previewW`/`previewH` are the canvas's device-pixel size, supplied only by the main thread, and must be given together |
| `download-model` | `{ id }` | Fetch + cache one model, reporting progress (harness) |
| `prepare` | `{ route: 'photo', cachedOnly? }` | Fetch + cache **everything** the route needs — ORT wasm, segmenter, line model — with combined progress. `cachedOnly: true` only checks cache existence (no bytes read) and replies `ready` or `absent`, so a fresh page load does not demand a download that already happened. The one gate the UI uses. |
| `diagnostics` | — | Return the log ring buffer |
| `export` | — | Encode the last render as a PNG and return its bytes |
| `compare` | `{ models[], settings }` | **Dev harness only** (§12) |

Worker → Main:

| Message | Payload |
| :--- | :--- |
| `log` | `{ level, category, message, ts, seq, data }`, or `{ batch: true, entries: [...] }` |
| `progress` | `{ stage, pct }` |
| `backend` | `{ provider: 'webgpu' \| 'wasm', f16: boolean }` |
| `model-status` | `{ id, state: 'absent' \| 'downloading' \| 'ready' \| 'error', loaded, total }` |
| `result` | `{ route, previewBitmap, meta }` — `previewBitmap` transferred |
| `export` | `{ bytes, width, height }` — `bytes` transferred |
| `error` | `{ stage, message, stack }` |

### 3.1 Stage 1 — Ingest, flatten alpha, downscale

1. **Cheap rejection before decode.** `if (blob.size > 40 MB) reject`.
2. **Decode.** `createImageBitmap(blob, { imageOrientation: 'from-image' })`.
   - `imageOrientation: 'from-image'` is **mandatory and unconditional**. Phone photos are stored landscape with an orientation tag; omitting this yields rotated output on every third image.
   - **Do not use `resizeWidth` / `resizeHeight` / `resizeQuality`.** Safari's support is inconsistent across releases, and the browser may decode full-size internally regardless. Downscale by drawing instead.
   - Input is restricted at the picker to `image/jpeg,image/png,image/webp` so that iOS transcodes HEIC to JPEG before it reaches us (§3.1.1).
3. **Pre-check dimensions.** If `width * height > 12_000_000`, still decode, then downscale in step 4 — the pixel cap is enforced by the canvas size, not by decode-time options.
4. **Draw to an `OffscreenCanvas`** whose long edge is `INGEST_MAX_EDGE`, with `imageSmoothingQuality: 'high'`, over a canvas pre-filled with pure white so transparent pixels composite to `#FFFFFF`.
5. **Extract `ImageData`**, then `bitmap.close()` immediately.
6. **Output:** `workRGBA` (`Uint8ClampedArray`, `workW × workH`), plus `srcW`, `srcH`, `workW`, `workH`.

Minimum accepted input edge: `MIN_INPUT_EDGE`. Below that, reject with a clear message rather than producing mush.

#### 3.1.1 Why HEIC is handled at the picker, not in the pipeline

iPhone cameras default to HEIC. iOS transcodes to JPEG for a file input whose `accept` excludes HEIC; with `accept="image/*"` it may hand over the original. Restricting `accept` makes the transcoding deterministic and removes an entire decode-failure branch. A HEIC decoder library is explicitly rejected: extra bytes to solve a problem WebKit already solves.

Transparency (PNG alpha) is flattened onto white in step 4 — never propagates downstream.

### 3.2 Stage 2 — Route selection (no classifier)

There is **no** automatic photo/flat classification. The histogram-and-Sobel heuristic in v2.3 is deleted.

Rationale: the input mix contains genuinely ambiguous cases (a character screenshot, a logo with a gradient, anti-aliased clipart, a car on a white studio background). A heuristic tuned on ~20 images would be wrong often and mysterious about it. Since the user is the only user, a deliberate one-tap choice is cheaper and strictly more accurate than a guess.

Behaviour:

- The **flat route is always computed** on ingest. It is pure JavaScript and costs hundreds of milliseconds, so there is no reason to gate it.
- The **photo route is computed on demand**, because it requires a 44 MB model.
- The UI presents the flat result immediately and offers photo mode as a distinct action (§11).

Both routes write to the same `lineMap` slot; selecting a route is selecting which `lineMap` feeds Stage 5. Switching routes must not require re-ingest.

### 3.3 Stage 3 — Photo line map

#### 3.3.1 Segmentation

**Masking is optional and OFF by default.** Reference outputs (Nano Banana) draw the whole scene — background included; masking removes the backdrop and scored much worse against them (hockey-player expected→ours chamfer 98.8 masked vs 8.9 unmasked). `render.mask` enables it explicitly.

Model (used only when masking is on): `onnx-community/ormbg-ONNX`, `onnx/model_uint8.onnx` (Apache-2.0, DIS/IS-Net architecture, 44,315,205 bytes). See §4 and §5.

Input construction:

- Resize `workRGBA` to exactly `PHOTO_SEG_EDGE × PHOTO_SEG_EDGE` (1024×1024, stretched — the model is fixed-input and accepts no geometry hints).
- Tensor: `float32 [1, 3, 1024, 1024]`, RGB, CHW.
- **Preprocessing is model-specific and is not ImageNet normalisation.** For this model: `x / 255`, **no** mean subtraction, **no** std division. (IS-Net's own config is `(x − 128) / 256`; the two are not interchangeable. Preprocessing is a field in the model registry, §4.2 — never hardcoded at a call site.)
- Output is `[1, 1, 1024, 1024]`, sigmoid-activated. Verify at runtime: if values fall outside `[0, 1]`, apply a sigmoid. Clamp to `[0, 1]`.

**Mask guard** — all of the following must hold:

- Non-finite values anywhere → unscale, clamp, and log a warning; do not fail the run.
- Mask minimum > 0.98 (i.e. everything foreground) → treat as "no mask", proceed unmasked, log loudly.
- Mask maximum < 0.02 (i.e. nothing foreground) → treat as "no mask", proceed unmasked, log loudly.

#### 3.3.2 Matte refinement

Optional bilateral filter on the matte (`MATTE_BILATERAL`, default **on**, `r = 3`) to suppress fur/texture speckle before it becomes an edge in the next step. This is the targeted mitigation for the fur problem; it is idle for smooth subjects.

#### 3.3.3 Compositing

Resample the 1024 matte to `PHOTO_LINE_EDGE` and composite: `out = mask * photo + (1 - mask) * 255`, per channel. Background becomes white, which is what makes the line extractor produce a clean subject outline rather than background clutter.

#### 3.3.4 Line extraction

Model: Informative Drawings (MIT), `line-drawings.onnx`, `sha256 1fef40b8f7126d827e30fbebccf95ae9b0b391795df926bf9366a821bad4f498`, 17,193,338 bytes.

- Graph signature: input `input` `float32 [batch, 3, height, width]`; output `output` `float32 [batch, 1, height, width]`. **Fully dynamic** — verified by header inspection.
- Resize the composited image so its long edge is `PHOTO_LINE_EDGE`, preserving aspect ratio **exactly**. Content dimensions then **pad with white to the next multiple of 32** for the model, and the output is **cropped back** to the exact content dimensions. Rounding the content dimensions up instead (e.g. 675 → 704) stretched the printed page by ~4%, which is what the device log showed; padding does not. No square padding and no `paddingOffsets` field survive — Stage 5's fit-and-center handles geometry from the exact dimensions.
- Tensor: `float32 [1, 3, H, W]`, RGB, CHW, range `[0, 1]`.
- Output: `[1, 1, H, W]`.

#### 3.3.5 Normalisation and polarity

The output ends in a sigmoid, so values are in `[0, 1]` — **v2.3's "threshold at 128" was applied to a `[0,1]` map and was therefore a latent total-failure bug.** The fix:

1. Map to `[0, 255]` by a fixed `× 255` (no per-image min-max, no contrast stretch).
2. Determine polarity by comparing the **overall mean against 0.5**: a line drawing is overwhelmingly paper, so a field that is mostly dark has the wrong polarity. (The earlier border-ring heuristic inverted the whole image whenever content touched the border — a cat meme with text across the top edge came out 63% ink.)
3. Emit `lineMap` in canonical form: 255 = paper, 0 = ink.
4. **Local contrast normalisation**: `ink' = min(1, ink / (localMean + eps))` with `localMean` a box blur of radius 2% of the long edge, `eps = 0.02`. Faint background responses are 5–10× weaker than foreground lines, so a global threshold drops them; dividing by the local mean lifts them. Measured on the reference set: average chamfer sum 11.2 → 8.2.

Note: because Stage 5 uses an **ink-coverage target** (§3.5.2) rather than a fixed threshold, any monotone rescaling of the values is mathematically irrelevant to the result. The normalisation above exists for storage uniformity, polarity decisions, and debug legibility — not because the threshold depends on it. This is a deliberate robustness property: the class of bug in item 1 above becomes harmless.

### 3.4 Stage 4 — Flat line map

Runs at `FLAT_MAX_EDGE` (2048), which is materially higher than the photo route because the whole path is pure JavaScript and the input class (logos, wordmarks) is the one that needs resolution. Sources below `FLAT_MIN_LONG_EDGE` (1024) are **bilinearly upscaled** first: the 3×3 morphology (open, mode filter) erases thin stripe/wordmark features that are only a few pixels wide.

1. **Colour space.** sRGB → linear via a 256-entry LUT, then linear RGB → OKLab. Stored as three `Float32Array`s at full resolution for the labelling pass; freed immediately after.
2. **K-means++ with adaptive K.**
   - `K_0 = 8`. Initialise on a 1/10 subsample (`SUBSAMPLE`).
   - Emit up to `KMEANS_PASSES = 3` full-resolution passes, exiting early on convergence.
   - After convergence, merge centroids closer than `KMEANS_DELTA_E = 5` in OKLab; iterations continue from the merged set. Final K typically 4–6, floor `K_MIN = 3`.
   - Seeded deterministically (`KMEANS_SEED`) so the same input always yields the same palette.
3. **Mode filter.** 3×3 on the label map (`Uint8Array`). Tie-break: prefer the centre pixel's label, else lowest index.
4. **Fringe removal — the double-line fix.** Anti-aliased edges between two flat colours produce blend colours that form their own thin clusters, which would otherwise become spurious double lines. For each label, apply a morphological **open** (`FRINGE_OPEN_R = 1`); pixels that do not survive are reassigned to the nearest surviving label by squared OKLab distance.
5. **Region merge.** Any label region below `MIN_REGION_FRAC` of total pixels is reassigned to its nearest neighbour.
6. **Boundary extraction.** A pixel is ink where it has a 4-neighbour with a different label.
7. **Anti-alias for upscale.** Blur the boundary field with a separable Gaussian, `σ ≈ 1`, producing a soft `lineMap` in canonical form.

Text handling: step 4 is what keeps wordmarks legible. Glyph edges of 2–3 px at 2048 survive the open; single-pixel fringes do not, which is the desired asymmetry.

### 3.5 Stage 5 — Print rasterisation

Input: the selected `lineMap`, its resolution, the source aspect, and settings.

#### 3.5.1 Framing

1. Target page = `PAPER[paper]` in the orientation implied by the source aspect (portrait if `srcH ≥ srcW`, else landscape). A4 and Letter are both supported.
2. Fit the aspect ratio into the page's **safe area** (page rect inset by `SAFE_MARGIN_PX` on all sides), centred. Remaining area is pure white.
3. Upsample the `lineMap` bilinearly into a `Uint8Array` of `[0,255]` (`linePage`) covering the fitted rect only — not the whole page. Quantising to `Uint8Array` here instead of keeping `Float32` saves 25 MB at page size.

#### 3.5.2 Ink-coverage threshold

Replaces v2.3's fixed threshold at 128, which produced wildly inconsistent density across images because the line extractor's output brightness tracks source contrast.

Algorithm:

1. Build a 256-bin histogram of `linePage` **over the fitted image rect only**. Margins are pure paper and must not dilute the target — otherwise a small drawing on a large page gets a systematically different density than a full-bleed one.
2. Walk bins upward from 0 (0 = ink), accumulating counts; choose the smallest `T` such that the accumulated fraction ≥ `inkTarget`.
3. Binarise: `binarized[i] = linePage[i] < T ? 0 : 255`.

Defaults: `INK_TARGET_PHOTO = 0.07` (range 0.03–0.15), `INK_TARGET_FLAT = 0.04` (range 0.015–0.08). The flat route has a much lower natural ink fraction because its ink *is* region boundaries, so the two routes need separate defaults. The UI slider is labelled **Line density** and maps to this target.

Result: density is consistent *across* images by construction, which is the property that makes a set of pages feel like one book rather than one-off images.

`binarized` is **retained** for the lifetime of the render, because the thickness slider operates downstream of it (§3.5.3).

#### 3.5.3 Stroke weighting

Exact Euclidean distance transform (Felzenszwalb–Huttenlocher, separable 1D squared-distance passes — not a chamfer approximation, so diagonals are not biased).

Let `s` be the signed distance: positive inside ink (distance to nearest paper pixel), negative outside. Then:

```
keep(i) = s[i] >= -(LINE_WIDTH_PX - 1) / 2
```

This dilates thin ink by `(W−1)/2` per side, giving a nominal `W`-px stroke with round joins and unbiased diagonals. Ink regions substantially thicker than `W` (solid fills) are **preserved as fills** in v1; a `HOLLOW_THICK` flag (default **off**) additionally caps them into outlines. Solid black blobs are uncolorable, so this flag is likely to be turned on after real-world testing — it is specified now so the behaviour is a setting, not a rewrite.

`LINE_WIDTH_PX` default 5, range 3–8 (1–1.7 pt at 300 DPI; the conventional range for a coloring page).

#### 3.5.4 Cleanup

Single `Int32Array` union-find using the negative-size-in-root trick, run twice:

1. **Pinholes (paper), 4-connected.** Components of paper smaller than `PINHOLE_AREA_PX` (140 px ≈ 1 mm² at 300 DPI) are filled.
2. **Specks (ink), 8-connected.** Components of ink smaller than `LINE_WIDTH_PX²` are removed.

4-connected for paper and 8-connected for ink is deliberate: holes are diagonal-leaky and should be filled generously; specks are diagonal-connected and should be removed generously.

Output: `finalBinary` (`Uint8Array`, 0/255), plus the retained `binarized`.

### 3.6 Stage 6 — Preview and export

#### 3.6.1 Preview

Downsample `finalBinary` to the canvas's **actual device pixel size** (not a fixed ~1000 px — that under-samples a 1290×2796 @3× screen), by area-averaging, then post as a transferred `ImageBitmap`. Area-averaging is required, not sampling: a sampled preview of 1-bit line art drops lines and shows artefacts the export does not have.

Pinch-zoom to 1:1 must be available, because judging whether a 5 px line reads correctly at 300 DPI is the primary visual quality question and cannot be answered from a fit-to-width view.

#### 3.6.2 Export

1. Encode a **1-bit (or grayscale) PNG** with a `pHYs` chunk of `11811 px/m` (= 300 DPI). Hand-rolled: signature, `IHDR` (bit depth 1, colour type 0), `pHYs`, `IDAT` via `CompressionStream('deflate')` with filter byte 0 per scanline, CRC32 table. Avoids RGBA expansion and avoids Safari's `convertToBlob` path entirely.
2. Deliver via **`navigator.share({ files: [pngFile] })`** — the native sheet offers *Save Image* (→ Photos, the user's actual workflow), *Print*, and AirDrop.
3. **Fallback**: if `navigator.share` or `canShare({files})` is unavailable (desktop browsers), fall back to an `<a download>` link.

`<a download>` alone is explicitly rejected as the primary path: it is unreliable inside a standalone iOS PWA, and that is the final step of the entire product.

---

## 4. Models, Licences, and the Registry

### 4.1 Licence table (verified against the Hub, not assumed)

| Component | Source | Licence | Status |
| :--- | :--- | :--- | :--- |
| Seg–ORMBg | `onnx-community/ormbg-ONNX` | **Apache-2.0** | ✅ cleared |
| Line extractor | Informative Drawings `line-drawings.onnx` | **MIT** | ✅ cleared |
| Runtime | `onnxruntime-web` | **MIT** | ✅ cleared |
| PNG encoder | hand-rolled, in-repo | — | ✅ no dependency |
| SVG (future) | `imagetracerjs` | Public Domain | ✅ if ever added |
| SVG (rejected) | Potrace / `potrace-wasm` | GPL-2.0 | ❌ never |
| Seg–IS-Net (**rejected**) | `onnx-community/ISNet-ONNX` | **AGPL-3.0** | ❌ see Appendix A #1 |
| Seg–BiRefNet_lite (alt) | `onnx-community/BiRefNet_lite-ONNX` | MIT | ✅ but 88 MB, no quantised variant |

**v2.3 claimed IS-Net was Apache-2.0 and "cleared for commercial use". It is AGPL-3.0.** The upstream DIS *code* is Apache-2.0, but no Apache-licensed ONNX conversion of those weights exists, and the repo SPEC cited declares AGPL on both card and tag. Shipping it would have forced the entire app to AGPL. ORMBg resolves this at the root: it is the same DIS/IS-Net **architecture**, retrained, and released Apache-2.0.

### 4.2 Segmenter registry

The segmenter is a data row, not a call site. This is what makes both the comparison harness (§12) and future model swaps configuration changes:

| Field | Meaning |
| :--- | :--- |
| `id` | Stable key, e.g. `ormbg-uint8` |
| `repo`, `revision` | Hub repo and **pinned commit SHA** |
| `file` | Path within the repo |
| `bytes`, `sha256` | Integrity check |
| `inputEdge` | Fixed input edge (1024 for all current entries) |
| `preprocess` | `'unit'` (`x/255`, no normalise) or `'isnet'` (`(x−128)/256`) |
| `outputActivation` | `'sigmoid'` \| `'raw'` |
| `domain` | `'general'` \| `'human'` — documentation only, never used for routing |

Registered candidates for the harness (§12):

| id | file | bytes | licence | domain |
| :--- | :--- | ---: | :--- | :--- |
| `ormbg-uint8` | `onnx/model_uint8.onnx` | 44.3 MB | Apache-2.0 | general |
| `ormbg-fp16` | `onnx/model_fp16.onnx` | 88.1 MB | Apache-2.0 | general |
| `ormbg-fp32` | `onnx/model.onnx` | 176.1 MB | Apache-2.0 | general |
| `birefnet-lite-fp16` | `onnx/model_fp16.onnx` (other repo) | 88.1 MB | MIT | general |
| `modnet-uint8` | `onnx/model_quantized.onnx` (other repo) | 6.6 MB | Apache-2.0 | human only |
| `u2netp-fp32` | `onnx/model.onnx` (other repo) | 4.6 MB | Apache-2.0 | general |

**v1 ships `ormbg-uint8` only.** The rest exist for the harness.

> ORMBg is trained on human images (the `schirrmacher/humans` dataset). It is expected to excel on sports-player photographs and to be merely adequate on cats and cars. `birefnet-lite-fp16` is the likely winner for general objects — but it has **no quantised variant**, so adopting it costs 88 MB. That trade-off is exactly what the harness exists to measure.

---

## 5. Model Pinning, Vendoring, and Integrity

### 5.1 Why versions are frozen

Hub repositories are mutable. `onnx-community/ormbg-ONNX`'s `main` was last rewritten on 2026-04-14. Auto-tracking it would silently change the output of every page ever generated by the app, which directly contradicts §2.6. **Models are frozen by default and bumped deliberately.**

### 5.2 Lock file

`models.lock.json` is the source of truth and is tiny:

```json
{
  "ormbg-uint8": {
    "repo": "onnx-community/ormbg-ONNX",
    "revision": "034e2d884afbab897e10e78fc5bb566b29533fd6",
    "file": "onnx/model_uint8.onnx",
    "bytes": 44315205,
    "sha256": "ffbcae62a7b675d616e64cb392ee028786c4cf74f83596590fba13733ef00171"
  }
}
```

Pinned by **commit SHA**, never by branch: a branch can be force-pushed, a SHA cannot. The `sha256` is not invented — Hugging Face returns the file's sha256 in `x-linked-etag` and its length in `x-linked-size`, so verification needs no extra tooling.

`deps.lock.json` does the same for `onnxruntime-web`: exact version (**1.31.1** at time of writing) plus hashes of every vendored file.

### 5.3 Vendoring

`scripts/vendor-deps.mjs` fetches each locked artifact by pinned SHA, verifies `sha256` and byte length, and writes it under `vendor/`. `vendor/` is **gitignored** — no 44 MB blobs in git history, and the models are still served **same-origin**, which is what makes the service worker's precache simple and "offline forever after first load" actually true.

### 5.4 Drift detection

- **Deploy (on merge):** run the vendoring script. If a pinned SHA no longer resolves, or a hash mismatches, the deploy fails. That is the sync guarantee.
- **Scheduled job:** `scripts/check-model-updates.mjs` compares each pinned revision with the repo's current `main` and opens an issue on drift. It **never** bumps the lock. Evaluating the new version is the harness's job (§12), and the bump is a deliberate act.

---

## 6. Deployment & PWA

1. **Static hosting only.** No backend, no server-side processing, no storage of user images, no telemetry.
2. **HTTPS is mandatory**, not merely preferred: `navigator.gpu`, service workers, and `navigator.share` all require a secure context. There is no `file://` path and no usable self-signed-cert path — iOS treats untrusted origins badly for exactly the features this app depends on.
3. **Install path is Safari.** On iOS, standalone "Add to Home Screen" is Safari-only; other engines produce a bookmark that opens inside that browser. The app must state this once, plainly, and not try to detect and nag.
4. **Storage container.** An installed home-screen web app gets its own storage partition, separate from Safari's. A model cached in Safari does **not** carry into the installed app — this must be anticipated in the copy and progress UI ("first run in this app needs the model"), not discovered as a bug.
5. **Durability.** Installed web apps are exempt from the 7-day script-writable-storage cap that applies to ordinary sites, which is a further reason the install path is the recommended one. `navigator.storage.persist()` is requested on first model download; `navigator.storage.estimate()` is displayed alongside download progress.
6. **Service worker** uses two cache tiers, both same-origin so no opaque-response caching is involved:
   - *Install precache* — the app shell, icons, and the ~0.12 MB ORT entry point. Small enough that activation is not delayed.
   - *First-fetch cache* — the 29.5 MB JSEP wasm and the 44 MB model. Prefetching these at install would mean a ~74 MB download before the app is usable, which is hostile on cellular and delays first launch. They are cached on their first successful fetch, which sits behind an explicit user action with progress.

   After first use both tiers are offline. The difference is only *when* each is fetched. Cache is versioned by a hash of every precached file's content, generated at deploy time (§9).
7. **No build step** (§9). The deployable artifact is the repository folder after vendoring.

---

## 7. Constants

All magic numbers live here and nowhere else.

### 7.1 Ingest and routes

| Constant | Value | Notes |
| :--- | ---: | :--- |
| `MAX_BLOB_BYTES` | 40 MB | pre-decode rejection |
| `MAX_INPUT_PIXELS` | 12 000 000 | post-decode, hostile-input guard |
| `MIN_INPUT_EDGE` | 64 px | below this, reject |
| `INGEST_MAX_EDGE` | 2048 px | single decode serves both routes |
| `FLAT_MAX_EDGE` | 2048 px | 2560 is a documented knob; see §7.3 |
| `PHOTO_SEG_EDGE` | 1024 px | fixed by the model |
| `PHOTO_LINE_EDGE` | 1024 px | v1 value; a parameter, not a constant in effect |
| `PHOTO_LOCAL_NORM_RADIUS_FRAC` | 0.02 |
| `PHOTO_LOCAL_NORM_EPS` | 0.02 |

### 7.2 Stage parameters

| Constant | Value |
| :--- | ---: |
| `MATTE_BILATERAL` | on, `r = 3` |
| `FLAT_MIN_LONG_EDGE` | 1024 px |
| `K_0` | 14 |
| `K_MIN` | 3 |
| `SUBSAMPLE` | 1/10 |
| `KMEANS_PASSES` | 3 |
| `KMEANS_DELTA_E` | 5 |
| `KMEANS_SEED` | fixed |
| `MODE_FILTER` | 3×3 |
| `FRINGE_OPEN_R` | 1 |
| `MIN_REGION_FRAC` | 0.0002 |
| `INK_TARGET_PHOTO` | 0.04 (0.02–0.10) |
| `INK_TARGET_FLAT` | 0.04 (0.015–0.08) |
| `LINE_WIDTH_PX` | 5 (3–8), flat default |
| `PHOTO_LINE_WIDTH_PX` | 4 (3–8) |
| `HOLLOW_THICK` | off |
| `PINHOLE_AREA_PX` | 140 |
| `SPECK_AREA_PX` | `LINE_WIDTH_PX²` |
| `DPI` | 300 |
| `PHYS_PX_PER_M` | 11811 |
| `SAFE_MARGIN_PX` | 75 (0.25 in) |
| `INFER_SOFT_BUDGET_MS` | 15000 |

### 7.3 Memory accounting (Letter portrait, 2550×3300 = 8.415 M px)

| Buffer | Type | Size |
| :--- | :--- | ---: |
| `workRGBA` | `Uint8ClampedArray` | 16.8 MB (@2048²) |
| `lineMap` (flat) | `Float32Array` | 16.8 MB (@2048²) |
| `linePage` | `Uint8Array` | 8.4 MB |
| `binarized` | `Uint8Array` | 8.4 MB |
| EDT scratch | `Float32Array` | 33.7 MB |
| `finalBinary` | `Uint8Array` | 8.4 MB |
| labeling (`uf` + `labels`) | 2 × `Int32Array` | 67.4 MB |

Sequenced so EDT is freed before labelling allocates. **Peak ≈ 85 MB** during
cleanup (`reweighted` 8.4 + output copy 8.4 + `uf` 33.7 + `labels` 33.7), and
≈ 130 MB with model weights resident.

Two corrections to the original table: labelling needs **two** `Int32Array`s
(disjoint-set forest plus labels), not one, and the earlier "~60 MB" figure
assumed a single shared buffer. The relabel table is a `Map` rather than a third
`Int32Array` — component counts are in the thousands, not the millions — which
saved 33.7 MB.

`FLAT_MAX_EDGE = 2560` raises the flat-route OKLab transient by ~57% (3 × 6.55 M × 4 B ≈ 78 MB) — permissible but the reason 2048 is the default.

### 7.4 Inference time policy

**Inference cannot be cancelled.** `InferenceSession.release()` does not abort an in-flight `run()`; v2.3's "on timeout, dispose the session (WebGPU runs cannot be cancelled)" is self-contradictory and is replaced by:

1. A pre-flight check: adapter present, `requestAdapter()` returned non-null, model bytes available. Refuse with an explanation rather than starting something pathological.
2. A watchdog that fires at `INFER_SOFT_BUDGET_MS`. On fire: log, mark the run *abandoned*, keep the UI in a "still working — this device is slow" state, and **never reuse that session** if it ever returns. Do not claim to have cancelled anything.
3. After an abandoned run completes or throws, dispose and recreate the session before the next run.

---

## 8. Observability

Non-negotiable v1 scope. The development machine is Linux and Safari Web Inspector is macOS-only, so **the app is the only debugger**. There is no on-device console.

### 8.1 Log ring buffer

- Fixed-capacity ring (512 entries) of `{ ts, level, category, message, data? }`.
- Categories: `lifecycle`, `backend`, `model`, `ingest`, `stage`, `perf`, `worker`, `ui`.
- Lives in the Worker and the main thread, merged on demand, ordered by timestamp.
- Every stage emits a `perf` entry with wall-clock duration and each stage's buffer footprint.

### 8.2 Captured failure sources

- `window.onerror`, `window.onunhandledrejection`.
- Worker `error` and `messageerror` events, with `filename`/`lineno`/`colno`.
- Every `postMessage` handler wrapped so a throw becomes an `error` message rather than a dead Worker.
- ORT specifics: provider actually selected, whether `shader-f16` is present, `session.run` rejections verbatim, model fetch failures with HTTP status.
- `navigator.storage.estimate()` snapshots before and after model download.

### 8.3 Surfacing

- **Production:** a discreet "Copy diagnostics" affordance, always present. It writes the full merged log plus environment (UA, `devicePixelRatio`, `navigator.gpu` presence, adapter info, `crossOriginIsolated`, storage estimate, settings) to the clipboard as plain text, for pasting into a terminal.
- **Dev (`dev.html` only):** the full log rendered live in a scrollable panel with level filtering and a per-stage timing table.

Errors must never be swallowed into silence: an uncaught stage error produces a visible message naming the stage.

---

## 9. Repository Layout, Tooling, and Dependencies

### 9.1 No build step

The deployable artifact is the repository folder after vendoring. No bundler, no transpiler, no `node_modules` at runtime. Rationale: the inner loop is already deploy-bound (§6), so the toolchain must not add a second layer of "works locally, not on the phone".

The fiddly parts are automated by two small scripts that run before deploy, which is the whole point: keep the artifact static, automate the error-prone bits.

```
SPEC.md                      this document
index.html  app.js           app shell: picker, route switch, sliders, export
worker.js                    orchestrator (module worker); only ORT importer
pipeline/
  stage1-ingest.js           decode, orientation, flatten, downscale
  stage3-photo.js            segment, composite, line-extract, normalise
  stage4-flat.js             OKLab, K-means++, mode, morph open, boundaries
  stage5-print.js            framing, ink-coverage threshold, reweight, cleanup
  stage6-export.js           preview, PNG writer (pHYs)
  edt.js                     exact Euclidean DT (Felzenszwalb–Huttenlocher)
  unionfind.js               Int32Array, negative-size-in-root
  colour.js                  sRGB→linear LUT, OKLab, ΔE
  segmenters.js              registry (§4.2)
  diagnostics.js             ring buffer, error hooks
dev.html  dev.js             model comparison harness (§12) + live log panel
sw.js                        precache; manifest block generated at deploy
models.lock.json             pinned model revisions + hashes
deps.lock.json               pinned ORT version + hashes
scripts/
  vendor-deps.mjs            fetch by pin, verify, write vendor/
  gen-sw-manifest.mjs        regenerate sw.js precache manifest
  check-model-updates.mjs    scheduled drift check; opens issues only
test/
  fixtures/                  ~8–12 synthetic inputs
  *.test.mjs                 node --test
vendor/                      gitignored: ORT js + .wasm, models
.github/workflows/
  deploy.yml                 vendor → gen manifest → deploy
  model-drift.yml            scheduled
```

### 9.2 `dev.html` is not deployed

`dev.html` and `dev.js` are excluded from the deployed artifact by the deploy workflow, and `index.html` never references them. This is a structural exclusion, not a disabled flag — there is no route, query parameter, or gate to stumble into.

### 9.3 Runtime dependency

`onnxruntime-web` **1.31.1**, pinned exactly in `deps.lock.json`.

- Import the **WebGPU entry point** (`onnxruntime-web/webgpu`, or the vendored equivalent). The default bundle contains no JSEP, so `executionProviders: ['webgpu']` silently degrades.
- Vendor the **asyncify** pair the 1.31 webgpu bundle actually loads: `ort-wasm-simd-threaded.asyncify.wasm` **and** `ort-wasm-simd-threaded.asyncify.mjs`. The `.bundle` entry does *not* inline the glue — it dynamic-imports that `.mjs` — and the WebGPU build does not use the `jsep` wasm at all. Vendoring `jsep.wasm` yields "no available backend found" with no hint at the cause.
- Set `env.wasm.wasmPaths` to the vendored directory. Do **not** rely on default resolution: ORT loads a companion `.mjs` glue file by dynamic `import()`, which has no valid base URL in some contexts.
- DOM-free stages must not import ORT; only `worker.js` does.

### 9.4 Deploy workflow

`vendor-deps.mjs` → `gen-sw-manifest.mjs` → deploy `index.html`, `app.js`, `worker.js`, `pipeline/`, `sw.js`, `manifest.webmanifest`, icons, `vendor/`. Exclude `dev.*`, `test/`, `scripts/`, `*.lock.json`.

---

## 10. Testing & Acceptance

The failure mode for this project is not a crash — it is a silently wrong stage. A rewrite of seven stages with no reference implementation, debugged through a log ring on a phone that cannot be single-stepped, will regress invisibly unless the pure stages are pinned by tests.

### 10.1 Unit tests (`node --test`, no browser, no DOM)

Run against the exact modules the Worker imports (§2.5 makes this possible):

- **EDT** — squared-distance values against hand-computed grids; 1-px line, solid block, diagonal line, empty, full.
- **Reweight** — a 1-px line reweights to exactly `LINE_WIDTH_PX`; a thick block is preserved with `HOLLOW_THICK` off and becomes a `W`-wide outline with it on.
- **Union-find** — component counts and sizes against known images; the negative-size-in-root invariant asserted directly; 4- vs 8-connectivity divergence on a checkerboard.
- **Ink-coverage threshold** — exact `T` for synthetic histograms; monotone-rescale invariance (multiply the whole map by 0.5, get the same binarisation); margins excluded from the histogram.
- **K-means** — fixed seed yields identical labels across runs; ΔE merge reduces K as expected; subsample path and full path agree on a trivial image.
- **Mode filter** — tie-break order.
- **Morphological open / fringe reassignment** — a synthetic two-colour field with an anti-aliased seam yields one boundary, not two.
- **Framing** — orientation selection from aspect; fit-and-center symmetry; safe margin respected on all four sides.
- **PNG writer** — signature, `IHDR` fields, `pHYs` = 11811, CRC32 of a known payload, `IDAT` inflates back to the input scanlines.
- **Canonical form** — every stage's output asserted to be 255=paper / 0=ink.

### 10.2 Fixtures

~8–12 synthetic images committed under `test/fixtures/`, kept small:

| Fixture | Exercises |
| :--- | :--- |
| transparent PNG | alpha flattening |
| EXIF-rotated JPEG | `imageOrientation` unconditional application |
| 4:3 landscape photo | landscape page orientation |
| portrait subject | portrait page orientation |
| flat logo with wordmark | flat route resolution / text survival |
| logo with gradient | fringe/double-line handling |
| cat-like texture | matte bilateral |
| low-contrast car | sparse-line case, density floor |
| 1-px line grid | reweight accuracy |
| solid black block | `HOLLOW_THICK` behaviour |
| 64×64 minimum | rejection boundary at `MIN_INPUT_EDGE` |

Fixtures are synthetic or generated, not pulled from the web, so licences stay clean.

### 10.3 Acceptance for v1

1. All unit tests pass in Node.
2. On the reference device (iPhone 13 Pro Max, iOS 27.0.1, Safari-installed PWA over HTTPS with WebGPU active): a photo of a person, a car photo, a cat photo, and a logo with text each produce a printable page that the user would reasonably colour, via *Save Image* into Photos, printed from the Photos app.
3. Total time from tap to saved PNG under ~30 s for a photo on a warm cache.
4. No network requests after first install, verified by watching the network panel across a full run.
5. Killing the app mid-run and relaunching leaves a working app (no poisoned cache).
6. Any failure produces a visible, stage-named error and a copyable diagnostic.

---

## 11. UI (structure only — minimal, function over form)

Deliberately basic HTML and CSS. System font, one column, `max-width` around 900 px on desktop, touch targets ≥ 44 px. No framework, no CSS library, no animation beyond a progress bar. Styling is explicitly out of scope for this document.

### 11.1 Single screen, top to bottom

1. **Header** — title, and a one-line note that on iOS the app should be added to the Home Screen from Safari.
2. **Picker** — `<input type="file" accept="image/jpeg,image/png,image/webp">`.
3. **Status line** — current state, plus a progress bar during work.
4. **Result canvas** — the preview, fit to width; pinch-zoom to 1:1.
5. **Route control** — segmented: `Flat` | `Photo`. Flat is available immediately; if the photo model is absent, `Photo` is labelled with its download cost and requires a confirming tap.
6. **Sliders** — *Line density* (ink-coverage target, per-route default) and *Line width* (3–8 px). Both re-run Stage 5 only, from retained buffers; neither re-runs a model. An optional **Remove background (mask)** checkbox is photo-only and off by default; toggling it re-runs Stage 3.
7. **Paper** — `Letter` | `A4`. Orientation follows the source automatically and is displayed, not chosen.
8. **Actions** — *Save / Share* (primary), *Copy diagnostics* (secondary, always present).

### 11.2 States the UI must render

`idle` · `decoding` · `rendering-flat` · `model-required` (with bytes and an explicit download action) · `model-downloading` (bytes, percent, storage estimate) · `rendering-photo` · `slow-backend` (WASM in use, expectations set) · `done` · `error` (stage-named, with diagnostics).

There is no auto-classification of the input (§3.2) and therefore no "we guessed wrong" state to explain.

---

## 12. Dev Harness (`dev.html` only)

Purpose: decide empirically which segmenter justifies its download. Never shipped (§9.2).

- **Compares full end-to-end output, not masks.** A mask thumbnail alone answers "which matte is prettier"; the decision is "which produces the better coloring page". Columns: mask preview, resulting line drawing, resulting print raster.
- **Plus a no-segmentation control column** (Informative Drawings on the unmasked frame), so it is visible whether a given model's mask earns its bytes at all.
- **Per-model metrics:** wall-clock per stage, peak memory, engine used, whether the mask guard tripped.
- **Sequential execution:** load one model, run, capture results, dispose session, load the next. Six candidates is ~230 MB if resident together, which is a tab kill on a 6 GB phone. The Stage-1 output is captured once and replayed, so comparisons are apples-to-apples.
- **Same settings for every column**, with the settings shown.

---

## 13. Revision History

- **v3.0** — full rewrite. Mobile-first. Segmenter replaced (AGPL → Apache-2.0). Route classifier removed. Fixed-threshold replaced by ink-coverage target. Informative Drawings normalisation bug fixed. Square-padding removed. HEIC/EXIF, PWA, diagnostics, testing, and deployment specified. All constants centralised in §7.
- **v2.3** — unreleased. Described an architecture the codebase never reached; contained the errors catalogued in Appendix A.
- **v2.4** — the prior shipped implementation (TEED + BiRefNet-lite, vector-stroke output, no worker). Discarded by this revision; retained only as evidence of what was tried.

---

## Appendix A — Errors in v2.3, and their disposition

| # | v2.3 claim | Verified reality | Disposition |
| :-- | :--- | :--- | :--- |
| 1 | "IS-Net (Apache-2.0) … cleared for commercial use" | `onnx-community/ISNet-ONNX` is **AGPL-3.0**; upstream DIS *code* is Apache-2.0 but no Apache ONNX weights exist | Segmenter replaced by ORMBg (Apache-2.0) |
| 2 | §3 specifies no segmentation preprocessing | ORMBg: `x/255`, no normalisation, fixed 1024². IS-Net: `(x−128)/256`. The old code used ImageNet mean/std — wrong for both | Per-model `preprocess` field in the registry (§4.2) |
| 3 | "WASM fallback: `model_uint8.onnx` or `model_int8.onnx`" | True for IS-Net and ORMBg; **neither exists** for BiRefNet_lite (fp32/fp16 only) | Registry lists actual files (§4.2) |
| 4 | §5 "threshold at 128" + §3 "clamp >200" | Informative Drawings ends in Sigmoid → `[0,1]`. Thresholding that at 128 marks the entire page as one class | Explicit `×255` mapping (§3.3.5) **and** coverage-target thresholding, which is invariant to monotone rescale (§3.5.2) |
| 5 | "On timeout, dispose the session (WebGPU runs cannot be cancelled)" | `release()` does not abort an in-flight `run()`; the sentence contradicts itself | Replaced by pre-flight + watchdog + never-reuse policy (§7.4) |
| 6 | "~1000 px preview" | Under-samples a 1290×2796 @3× screen; 4–6 px line weight cannot be judged | Preview at device pixel size + 1:1 pinch-zoom (§3.6.1) |
| 7 | No threading detail | WebGPU requires the `/webgpu` entry point; the default bundle has no JSEP. The prior implementation imported the default bundle and silently ran WASM-only | Pinned import path and vendored `.wasm` (§9.3) |
| 8 | "Pad to square tensor. Store `paddingOffsets`" | The model is fully dynamic `[batch,3,H,W]`; squaring is unnecessary and loses resolution | Round dimensions to ×32, no padding, `paddingOffsets` deleted (§3.3.4) |
| 9 | §2 Stage 2 auto-classifies photo vs flat | Would misfire on the actual input mix, with no recourse beyond an override it also specified | Classifier deleted; both routes presented (§3.2) |
| 10 | "Single fixed threshold at 128. No Otsu, no contrast stretch." | Deterministic, but produces inconsistent density across images — the most visible quality defect a coloring page can have | Ink-coverage target (§3.5.2) |
| 11 | Absent | iPhone input is HEIC with an EXIF orientation tag | `accept` restriction + `imageOrientation: 'from-image'` + canvas downscale (§3.1) |
| 12 | Absent | WebGPU/service workers/share require a secure context; iOS PWA install is Safari-only and gets a separate storage container | Deployment section (§6) |
| 13 | Absent | No way to debug a Worker on a phone from Linux | Observability as v1 scope (§8) |
| 14 | Absent | No UI, PWA, testing, or tooling specification | §6, §9, §10, §11 |
| 15 | "Peak ≈ 78–80 MB" | Omitted live buffers: `linePage`, `binarized`, `finalBinary`, and the flat route's `Float32Array` | Recomputed per buffer (§7.3): ~60 MB Stage 5, ~95 MB resident, ~140 MB with weights |
