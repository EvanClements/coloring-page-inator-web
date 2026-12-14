import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    createLog,
    levelRank,
    formatEntry,
    mergeLogs,
    installGlobalCapture,
    guard,
    envSnapshot,
    DEFAULT_CAPACITY,
    LEVELS,
} from '../pipeline/diagnostics.js';

/** Deterministic clock: each call advances by 1 ms. */
function clock(start = 1_700_000_000_000) {
    let t = start;
    return () => (t += 1);
}

test('levels rank in the documented order and reject unknown names', () => {
    assert.ok(LEVELS.debug < LEVELS.info);
    assert.ok(LEVELS.info < LEVELS.warn);
    assert.ok(LEVELS.warn < LEVELS.error);
    assert.equal(levelRank('warn'), 30);
    assert.throws(() => levelRank('warning'), /unknown log level/);
});

test('ring buffer evicts oldest entries and counts the drops', () => {
    const log = createLog({ capacity: 4, now: clock() });
    for (let i = 0; i < 6; i++) log.info('stage', `entry ${i}`);

    assert.equal(log.size(), 4);
    assert.equal(log.dropped(), 2);
    assert.deepEqual(log.entries().map((e) => e.message), [
        'entry 2',
        'entry 3',
        'entry 4',
        'entry 5',
    ]);
});

test('entries() is a defensive copy', () => {
    const log = createLog({ capacity: 4, now: clock() });
    log.info('stage', 'original');

    const first = log.entries();
    first[0].message = 'mutated';
    first.push({ fake: true });

    assert.equal(log.size(), 1);
    assert.equal(log.entries()[0].message, 'original');
});

test('level filtering returns only entries at or above the threshold', () => {
    const log = createLog({ capacity: 8, now: clock() });
    log.debug('stage', 'd');
    log.info('stage', 'i');
    log.warn('stage', 'w');
    log.error('stage', 'e');

    assert.deepEqual(log.entries({ minLevel: 'warn' }).map((e) => e.level), ['warn', 'error']);
    assert.deepEqual(log.entries({ minLevel: 'debug' }).map((e) => e.level), [
        'debug',
        'info',
        'warn',
        'error',
    ]);
});

test('sequence numbers are monotonic and survive wraparound', () => {
    const log = createLog({ capacity: 3, now: clock() });
    for (let i = 0; i < 10; i++) log.info('stage', `e${i}`);
    const seqs = log.entries().map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'seq must increase');
    assert.equal(seqs.at(-1), 10, 'seq must not reset when the ring wraps');
});

test('clear() resets size and dropped but not the sequence counter', () => {
    const log = createLog({ capacity: 2, now: clock() });
    log.info('stage', 'a');
    log.info('stage', 'b');
    log.info('stage', 'c');
    assert.equal(log.dropped(), 1);

    log.clear();
    assert.equal(log.size(), 0);
    assert.equal(log.dropped(), 0);
    assert.deepEqual(log.entries(), []);

    const after = log.info('stage', 'd');
    assert.equal(after.seq, 4);
});

test('timer measures elapsed time and logs it once', () => {
    const log = createLog({ capacity: 8, now: clock() });
    const stop = log.timer('stage', 'ingest');
    const ms = stop({ w: 2048 });

    assert.equal(ms, 1);
    assert.equal(stop({ redundant: true }), 0, 'second call must be inert');

    const entries = log.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].category, 'perf');
    assert.equal(entries[0].message, 'ingest 1ms');
    assert.deepEqual(entries[0].data, { ms: 1, scope: 'stage', w: 2048 });
});

test('subscribers receive each entry and unsubscribe cleanly', () => {
    const log = createLog({ capacity: 8, now: clock() });
    const seen = [];
    const off = log.subscribe((e) => seen.push(e.message));

    log.info('stage', 'one');
    log.info('stage', 'two');
    assert.deepEqual(seen, ['one', 'two']);

    off();
    log.info('stage', 'three');
    assert.deepEqual(seen, ['one', 'two']);
});

test('a throwing subscriber does not break logging', () => {
    const log = createLog({ capacity: 4, now: clock() });
    log.subscribe(() => {
        throw new Error('listener blew up');
    });
    assert.doesNotThrow(() => log.info('stage', 'still logged'));
    assert.equal(log.size(), 1);
});

test('toText includes environment, settings and every retained line', () => {
    const log = createLog({ capacity: 4, now: clock() });
    log.info('backend', 'provider=webgpu');
    log.error('model', 'fetch failed', { status: 404 });

    const text = log.toText({
        env: { ua: 'FakeAgent/1.0', webgpu: true, standalone: undefined },
        settings: { density: 0.07, width: 5 },
    });

    assert.match(text, /diagnostics/);
    assert.match(text, /ua: FakeAgent\/1\.0/);
    assert.match(text, /webgpu: true/);
    assert.match(text, /standalone: -/, 'undefined environment fields render as a dash');
    assert.match(text, /settings: \{"density":0\.07,"width":5\}/);
    assert.match(text, /entries: 2 \(capacity 4, dropped 0\)/);
    assert.match(text, /INFO\s+backend\s+provider=webgpu/);
    assert.match(text, /ERROR\s+model\s+fetch failed \{"status":404\}/);
});

test('formatEntry survives a non-serialisable data payload', () => {
    const cyclic = {};
    cyclic.self = cyclic;
    const line = formatEntry({
        ts: 0,
        level: 'warn',
        category: 'stage',
        message: 'cyclic',
        data: cyclic,
    });
    assert.match(line, /\[unserialisable\]/);
});

test('mergeLogs interleaves two sources chronologically', () => {
    const main = createLog({ capacity: 8, now: clock(1000) });
    const worker = createLog({ capacity: 8, now: clock(1000) });

    main.info('ui', 'a'); // ts 1001
    worker.info('stage', 'b'); // ts 1001
    main.info('ui', 'c'); // ts 1002
    worker.info('stage', 'd'); // ts 1002

    const merged = mergeLogs(main, worker);
    assert.deepEqual(merged.map((e) => e.message), ['a', 'b', 'c', 'd']);
    assert.deepEqual(merged.map((e) => e.ts), [1001, 1001, 1002, 1002]);
});

test('mergeLogs accepts raw arrays and ignores falsy sources', () => {
    const entries = [{ ts: 5, seq: 1, level: 'info', category: 'x', message: 'm' }];
    assert.deepEqual(mergeLogs(null, entries, undefined).map((e) => e.message), ['m']);
});

test('installGlobalCapture records errors, rejections and messageerrors', () => {
    const listeners = new Map();
    const target = {
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type) => listeners.delete(type),
    };
    const log = createLog({ capacity: 8, now: clock() });

    const detach = installGlobalCapture(log, target);
    assert.deepEqual([...listeners.keys()].sort(), ['error', 'messageerror', 'unhandledrejection']);

    listeners.get('error')({
        message: 'boom',
        filename: 'worker.js',
        lineno: 12,
        colno: 3,
        error: { stack: 'at foo' },
    });
    listeners.get('unhandledrejection')({ reason: new Error('nope') });
    listeners.get('messageerror')({ message: 'bad clone' });

    const entries = log.entries();
    assert.equal(entries.length, 3);
    assert.match(entries[0].message, /uncaught: boom/);
    assert.deepEqual(entries[0].data.filename, 'worker.js');
    assert.match(entries[1].message, /unhandled rejection: nope/);
    assert.match(entries[2].message, /messageerror/);

    detach();
    assert.equal(listeners.size, 0, 'detach removes every listener');
});

test('installGlobalCapture tolerates a target with no addEventListener', () => {
    const log = createLog({ capacity: 4, now: clock() });
    assert.doesNotThrow(() => installGlobalCapture(log, undefined)());
    assert.doesNotThrow(() => installGlobalCapture(log, {})());
});

test('guard logs a throwing handler, reports it, and does not rethrow', async () => {
    const log = createLog({ capacity: 8, now: clock() });
    const reported = [];

    const wrapped = guard(
        async () => {
            throw new Error('stage exploded');
        },
        log,
        { category: 'worker', label: 'ingest', onError: (e) => reported.push(e.message) }
    );

    const result = await wrapped();
    assert.equal(result, undefined, 'a failed handler must not kill the worker');

    const entries = log.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].level, 'error');
    assert.match(entries[0].message, /ingest failed: stage exploded/);
    assert.deepEqual(reported, ['stage exploded']);
});

test('guard passes through the handler return value', async () => {
    const log = createLog({ capacity: 4, now: clock() });
    const wrapped = guard((a, b) => a + b, log, { label: 'add' });
    assert.equal(await wrapped(2, 3), 5);
    assert.equal(log.size(), 0, 'a successful handler logs nothing');
});

test('guard survives a throwing onError callback', async () => {
    const log = createLog({ capacity: 4, now: clock() });
    const wrapped = guard(
        () => {
            throw new Error('x');
        },
        log,
        {
            onError: () => {
                throw new Error('reporter also broken');
            },
        }
    );
    assert.equal(await wrapped(), undefined);
    assert.equal(log.size(), 1);
});

test('envSnapshot reads defensively', () => {
    const full = envSnapshot({
        navigator: { userAgent: 'UA', hardwareConcurrency: 6, gpu: {}, standalone: true, language: 'en-US' },
        devicePixelRatio: 3,
        crossOriginIsolated: false,
    });
    assert.equal(full.ua, 'UA');
    assert.equal(full.dpr, 3);
    assert.equal(full.webgpu, true);
    assert.equal(full.crossOriginIsolated, false);
    assert.equal(full.standalone, true);

    // navigator.gpu present but null: the adapter path fails, so report false.
    assert.equal(envSnapshot({ navigator: { gpu: null } }).webgpu, false);

    const empty = envSnapshot(undefined);
    assert.equal(empty.webgpu, false);
    assert.equal(empty.ua, undefined);
});

test('default capacity matches the spec', () => {
    assert.equal(DEFAULT_CAPACITY, 512);
    assert.equal(createLog().capacity, 512);
});
