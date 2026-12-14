/**
 * Storage quota helpers (SPEC §6).
 *
 * Two facts drive this file:
 *
 * 1. An installed home-screen web app on iOS gets its **own** storage container,
 *    separate from Safari's. A 44 MB model cached in Safari does not carry into
 *    the installed app, so the first run there refetches. That has to be
 *    anticipated in the copy, not discovered.
 * 2. WebKit evicts script-writable storage under pressure. Requesting
 *    persistence and *showing the estimate* is the only signal available.
 *
 * DOM-free: the StorageManager is passed in.
 */

/**
 * Ask for persistent storage. May be a no-op or resolve false where the
 * permission prompt is absent; neither is an error.
 *
 * @param {object} [storage] `navigator.storage`
 * @returns {Promise<boolean>}
 */
export async function requestPersistence(storage) {
    if (!storage || typeof storage.persist !== 'function') return false;
    try {
        if (typeof storage.persisted === 'function' && (await storage.persisted())) return true;
        return (await storage.persist()) === true;
    } catch {
        return false;
    }
}

/**
 * @param {object} [storage]
 * @returns {Promise<{usage: number|null, quota: number|null, available: boolean}>}
 */
export async function storageEstimate(storage) {
    if (!storage || typeof storage.estimate !== 'function') {
        return { usage: null, quota: null, available: false };
    }
    try {
        const { usage, quota } = (await storage.estimate()) ?? {};
        return {
            usage: Number.isFinite(usage) ? usage : null,
            quota: Number.isFinite(quota) ? quota : null,
            available: true,
        };
    } catch {
        return { usage: null, quota: null, available: false };
    }
}

/** Human-readable byte count for the UI. */
export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['kB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * One-line summary for the download-progress UI: "12.3 MB of 44.3 MB · 210 MB
 * free". Every part is optional, because none of it is guaranteed to exist.
 */
export function describeStorage(estimate, { loaded, total } = {}) {
    const parts = [];
    if (Number.isFinite(loaded) && Number.isFinite(total)) {
        parts.push(`${formatBytes(loaded)} of ${formatBytes(total)}`);
    }
    if (estimate?.available && estimate.quota !== null) {
        const free = estimate.quota - (estimate.usage ?? 0);
        parts.push(`${formatBytes(free)} free`);
    }
    return parts.join(' · ');
}
