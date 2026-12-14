# coloring-page-inator-web

Turns an image into a printable coloring page. Runs entirely in the browser.

- **Offline after first load.** No backend, no accounts, no telemetry, no upload
  path. Images never leave the device.
- **Mobile-first.** Built for a phone camera roll, saved back to Photos, printed
  from Photos.
- **Two rendering routes.** *Flat* handles logos, clipart and flat graphics
  (instant, pure JavaScript, no model). *Photo* handles people, animals and
  objects (needs a ~44 MB segmentation model, downloaded once).

Status: the v3.0 rewrite is in progress. `SPEC.md` is the source of truth for
behaviour; `TODO.md` tracks delivery; `STATUS.md` is generated from `TODO.md`.

## Requirements

[`SPEC.md`](SPEC.md) is authoritative. The constraints that shape everything:

- **HTTPS is mandatory.** WebGPU, service workers and `navigator.share` all need
  a secure context, so there is no `file://` path and no self-signed-cert path.
- **iOS install is Safari-only.** Other engines create a bookmark, not a
  standalone app. An installed app also gets its own storage container, separate
  from Safari's, so the model is downloaded once per container.
- **Permissive licences only.** No GPL, no AGPL, no non-commercial clauses — the
  app is distributed as source to the browser. See SPEC §4.
- **No build step.** The deployable artifact is this directory. Model weights and
  the ONNX runtime are fetched into `vendor/` (gitignored) at deploy time and
  pinned by commit SHA.

## Development

```sh
npm test                                   # pure-stage unit tests, no browser
python3 scripts/report.py --todo .          # regenerate STATUS.md from TODO.md
scripts/install-hooks.sh                    # per clone: gate commits on STATUS.md
```

Git hooks are not version controlled, so a fresh clone must run
`scripts/install-hooks.sh` once. After that a commit is blocked when `STATUS.md`
is stale against `TODO.md`.

There is no dev server. Because of the secure-context requirement, testing on a
phone means deploying: GitHub Pages already serves `main` over enforced HTTPS at
<https://evanclements.github.io/coloring-page-inator-web/>.

## Layout

```
SPEC.md          behaviour spec (source of truth)
TODO.md          tracked work; STATUS.md is generated from it
pipeline/        DOM-free pipeline stages; the only unit-tested code
test/            node --test suites + synthetic fixtures
scripts/         report.py (progress board), vendoring and hook installers
dev.html         model comparison harness — never deployed
```

`pipeline/` is deliberately DOM-free and Worker-free: typed arrays in, typed
arrays out. That is what makes the stages testable in Node and reusable by the
dev harness.
