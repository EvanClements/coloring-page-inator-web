/**
 * Worker entry point.
 *
 * Deliberately thin: all logic lives in `pipeline/worker-runtime.js` so it can
 * be tested with a fake global. This file's only jobs are to supply the real
 * platform (createImageBitmap + OffscreenCanvas) and the real `self`.
 *
 * This is also the only module allowed to import `onnxruntime-web` — the pure
 * stages must never see it (SPEC §9.3).
 */
import { createRuntime } from './pipeline/worker-runtime.js';

const runtime = createRuntime(self, {
    platform: {
        // SPEC §3.1: orientation is applied unconditionally, because phone
        // photos are stored landscape with an EXIF tag.
        decode: (blob) => createImageBitmap(blob, { imageOrientation: 'from-image' }),

        // Downscaling is done by drawing, never with resizeWidth/resizeHeight:
        // Safari's decode-time resize support is inconsistent.
        makeCanvas: (w, h) => new OffscreenCanvas(w, h),

        // RGBA in, ImageBitmap out. A bitmap is transferable, so the preview
        // crosses to the main thread without a copy.
        createPreviewBitmap: ({ rgba, w, h }) => createImageBitmap(new ImageData(rgba, w, h)),
    },
});

self.addEventListener('message', (event) => {
    void runtime.dispatch(event.data);
});
