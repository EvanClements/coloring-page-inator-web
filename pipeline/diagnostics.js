/**
 * Diagnostics: a ring-buffer logger, global error capture, and a text exporter.
 *
 * This is v1 scope, not a nice-to-have. SPEC §8: the development machine is
 * Linux and Safari Web Inspector is macOS-only, so on the target device the app
 * is the only debugger. Every stage logs through here, and the copyable export
 * is the only way a Worker failure reaches a human.
 *
 * DOM-free by construction: global hooks are *installed onto a passed-in
 * object*, never referenced directly, so this module stays testable in Node and
 * usable from both the main thread and a Worker. No DOM.
 */

export const LEVELS = Object.freeze({
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
});

/** Numeric rank for a level name. Throws on an unknown level (a silent typo
 * would otherwise discard the log line that mattered). */
export function levelRank(name) {
    const rank = LEVELS[name];
    if (rank === undefined) {
        throw new TypeError(`unknown log level '${name}'; expected one of ${Object.keys(LEVELS).join(', ')}`);
    }
    return rank;
}

export const DEFAULT_CAPACITY = 512;

/**
 * @param {{capacity?: number, now?: () => number}} [options]
 * @returns {object} logger
 */
export function createLog({ capacity = DEFAULT_CAPACITY, now = () => Date.now() } = {}) {
    if (!Number.isInteger(capacity) || capacity < 1) {
        throw new RangeError(`capacity must be a positive integer, got ${capacity}`);
    }

    const buffer = new Array(capacity);
    const listeners = new Set();

    let head = 0; // next write slot
    let count = 0; // filled slots, <= capacity
    let dropped = 0; // entries evicted by the ring
    let seq = 0; // monotonically increasing, never reused

    function write(level, category, message, data) {
        const rank = levelRank(level);
        const entry = {
            seq: ++seq,
            ts: now(),
            level,
            rank,
            category: String(category ?? 'general'),
            message: String(message ?? ''),
            ...(data === undefined ? {} : { data }),
        };

        if (count === capacity) {
            dropped++;
        } else {
            count++;
        }
        buffer[head] = entry;
        head = (head + 1) % capacity;

        for (const fn of listeners) {
            try {
                fn(entry);
            } catch {
                // A broken listener must never break logging.
            }
        }
        return entry;
    }

    const log = {
        capacity,
        write,

        debug: (category, message, data) => write('debug', category, message, data),
        info: (category, message, data) => write('info', category, message, data),
        warn: (category, message, data) => write('warn', category, message, data),
        error: (category, message, data) => write('error', category, message, data),

        /** Log a measured duration under the `perf` category. */
        perf(category, label, ms, data) {
            return write('info', 'perf', `${label} ${ms}ms`, { ms, scope: category, ...data });
        },

        /**
         * Start a timer. The returned function logs once and returns the
         * elapsed milliseconds, so `const stop = log.timer('stage', 'edt'); ...;
         * stop({ w, h })` costs one line.
         */
        timer(category, label) {
            const t0 = now();
            let stopped = false;
            return (data) => {
                if (stopped) return 0;
                stopped = true;
                const ms = now() - t0;
                log.perf(category, label, ms, data);
                return ms;
            };
        },

        /**
         * Chronological snapshot, oldest first. Always a fresh array of fresh
         * objects, so callers cannot mutate the buffer.
         */
        entries({ minLevel = 'debug' } = {}) {
            const min = levelRank(minLevel);
            const start = (head - count + capacity) % capacity;
            const out = [];
            for (let i = 0; i < count; i++) {
                const entry = buffer[(start + i) % capacity];
                if (entry.rank >= min) out.push({ ...entry });
            }
            return out;
        },

        size: () => count,
        dropped: () => dropped,

        clear() {
            buffer.fill(undefined);
            head = 0;
            count = 0;
            dropped = 0;
        },

        /** @returns {() => void} unsubscribe */
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },

        /**
         * Plain-text export for the "Copy diagnostics" affordance: environment,
         * settings, then every retained line. Must be self-contained, because
         * it is pasted somewhere this app has no access to.
         */
        toText({ title = 'coloring-page-inator-web — diagnostics', env, settings } = {}) {
            const lines = [title, `generated: ${new Date(now()).toISOString()}`];

            if (env && typeof env === 'object') {
                for (const [k, v] of Object.entries(env)) {
                    lines.push(`${k}: ${v === undefined ? '-' : String(v)}`);
                }
            }
            if (settings && typeof settings === 'object') {
                lines.push(`settings: ${safeJson(settings)}`);
            }

            lines.push(`entries: ${count} (capacity ${capacity}, dropped ${dropped})`);
            lines.push('');
            for (const entry of log.entries()) lines.push(formatEntry(entry));
            return lines.join('\n');
        },
    };

    return log;
}

function safeJson(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return '"[unserialisable]"';
    }
}

export function formatEntry(entry) {
    const ts = new Date(entry.ts).toISOString();
    const level = entry.level.toUpperCase().padEnd(5);
    const category = entry.category.slice(0, 10).padEnd(10);
    const data = entry.data === undefined ? '' : ` ${safeJson(entry.data)}`;
    return `${ts} ${level} ${category} ${entry.message}${data}`;
}

/**
 * Merge several logs (main thread + Worker) into one chronological list.
 * Sorted by timestamp, then by sequence number so the order is deterministic
 * when two entries share a millisecond.
 */
export function mergeLogs(...sources) {
    const flat = [];
    for (const source of sources) {
        if (!source) continue;
        const entries = Array.isArray(source) ? source : source.entries();
        for (const entry of entries) flat.push(entry);
    }
    flat.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
    return flat;
}

/**
 * Attach error/rejection/messageerror capture to a global object.
 *
 * @param {object} log logger from `createLog`
 * @param {object} target `window` or `self`; anything with addEventListener
 * @returns {() => void} detach
 */
export function installGlobalCapture(log, target, { rethrow = false } = {}) {
    if (!target || typeof target.addEventListener !== 'function') {
        return () => {};
    }

    const onError = (event) => {
        const err = event?.error;
        log.error('lifecycle', `uncaught: ${event?.message ?? err?.message ?? 'unknown error'}`, {
            filename: event?.filename,
            lineno: event?.lineno,
            colno: event?.colno,
            stack: err?.stack,
        });
    };

    const onRejection = (event) => {
        const reason = event?.reason;
        log.error('lifecycle', `unhandled rejection: ${reason?.message ?? String(reason)}`, {
            stack: reason?.stack,
        });
    };

    const onMessageError = (event) => {
        log.warn('worker', `messageerror: ${event?.message ?? 'could not deserialise a message'}`);
    };

    target.addEventListener('error', onError);
    target.addEventListener('unhandledrejection', onRejection);
    target.addEventListener('messageerror', onMessageError);

    void rethrow;

    return () => {
        target.removeEventListener?.('error', onError);
        target.removeEventListener?.('unhandledrejection', onRejection);
        target.removeEventListener?.('messageerror', onMessageError);
    };
}

/**
 * Wrap a message handler so a throw becomes a logged, reported error rather
 * than a dead Worker (SPEC §8.2). Never rethrows: a failed `postMessage`
 * handler must not take the whole Worker with it.
 *
 * @param {Function} fn
 * @param {object} log
 * @param {{category?: string, label?: string, onError?: (err: Error) => void}} [options]
 */
export function guard(fn, log, { category = 'worker', label = 'handler', onError } = {}) {
    return async function guarded(...args) {
        try {
            return await fn(...args);
        } catch (err) {
            log.error(category, `${label} failed: ${err?.message ?? String(err)}`, {
                stack: err?.stack,
            });
            if (onError) {
                try {
                    onError(err);
                } catch {
                    // Reporting failure must not cascade.
                }
            }
            return undefined;
        }
    };
}

/**
 * Snapshot the environment fields that matter when triaging a report.
 * Defensive: every field is optional, because this runs on paths where a
 * feature may be entirely absent.
 *
 * @param {object} [scope] `window` or `self`
 */
export function envSnapshot(scope) {
    const nav = scope?.navigator ?? {};
    return {
        ua: nav.userAgent,
        dpr: scope?.devicePixelRatio,
        hardwareConcurrency: nav.hardwareConcurrency,
        webgpu: nav.gpu === undefined ? false : nav.gpu !== null,
        crossOriginIsolated: scope?.crossOriginIsolated,
        standalone: nav.standalone,
        language: nav.language,
    };
}
