#!/usr/bin/env node
/**
 * Drift check for pinned model revisions (SPEC §5.4).
 *
 * Compares each pinned commit SHA in `models.lock.json` with the repo's current
 * `main` head. It NEVER bumps the lock: an upstream change has to be evaluated
 * (the dev harness) and accepted deliberately, because a model swap silently
 * changes the output of every page previously generated.
 *
 *   node scripts/check-model-updates.mjs                 # human-readable
 *   node scripts/check-model-updates.mjs --github-output # writes drift.md + GITHUB_OUTPUT
 *
 * Exit code is 0 whether or not drift is found; non-zero only if the check
 * itself failed (network) — a scheduled job should not fail on drift, it should
 * open an issue.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {object} lock parsed models.lock.json
 * @param {{fetchImpl?: Function}} [deps]
 * @returns {Promise<Array<{id: string, repo: string, pinned: string, head: string|null,
 *                          drifted: boolean, error?: string}>>}
 */
export async function checkDrift(lock, { fetchImpl = globalThis.fetch } = {}) {
    const results = [];
    for (const [id, m] of Object.entries(lock.models ?? {})) {
        const url = `https://huggingface.co/api/models/${m.repo}`;
        let head = null;
        let error;
        try {
            const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
            if (!res.ok) error = `HTTP ${res.status}`;
            else head = (await res.json()).sha ?? null;
        } catch (err) {
            error = err?.message ?? String(err);
        }
        results.push({
            id,
            repo: m.repo,
            pinned: m.revision,
            head,
            drifted: Boolean(head) && head !== m.revision,
            ...(error ? { error } : {}),
        });
    }
    return results;
}

export function formatReport(results) {
    const lines = ['Model revision drift check (never auto-bumps the lock):', ''];
    for (const r of results) {
        if (r.error) lines.push(`  ERROR   ${r.id}  (${r.repo}): ${r.error}`);
        else if (r.drifted) {
            lines.push(`  DRIFT   ${r.id}  (${r.repo})`);
            lines.push(`            pinned ${r.pinned}`);
            lines.push(`            main   ${r.head}`);
        } else lines.push(`  ok      ${r.id}  (${r.repo}) @ ${r.pinned.slice(0, 12)}`);
    }
    return lines.join('\n');
}

async function main() {
    const args = new Set(process.argv.slice(2));
    const lock = JSON.parse(await readFile(join(ROOT, 'models.lock.json'), 'utf8'));
    const results = await checkDrift(lock);
    console.log(formatReport(results));

    const drifted = results.filter((r) => r.drifted);
    if (args.has('--github-output')) {
        const ghOut = process.env.GITHUB_OUTPUT;
        if (ghOut) {
            await writeFile(ghOut, `drifted=${drifted.length > 0}\ncount=${drifted.length}\n`, { flag: 'a' });
        }
        await writeFile(
            join(ROOT, 'drift.md'),
            [
                'The scheduled drift check found pinned model revisions that no longer match upstream `main`.',
                '',
                ...drifted.map(
                    (r) =>
                        `- **${r.id}** (\`${r.repo}\`)\n  - pinned: \`${r.pinned}\`\n  - upstream main: \`${r.head}\``
                ),
                '',
                'This check never bumps the lock. Evaluate the change with the dev harness before accepting it.',
            ].join('\n')
        );
    }
    // Finding drift is not a failure of this job; the workflow decides.
    process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main();
}
