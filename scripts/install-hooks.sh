#!/bin/sh
# Install the pre-commit hook that gates commits on STATUS.md being current.
#
#   scripts/install-hooks.sh
#
# Hooks live in .git/hooks and are not version controlled, so this script is
# the source of truth for the hook body. It refuses to overwrite a foreign
# pre-commit hook and never commits or amends anything.
set -eu

root=$(git rev-parse --show-toplevel)
hook="$root/.git/hooks/pre-commit"

if [ -e "$hook" ] && ! grep -q "swd-progress-report" "$hook" 2>/dev/null; then
    echo "refusing: $hook exists and was not installed by this script" >&2
    exit 1
fi

tmp="$hook.tmp.$$"
cat > "$tmp" <<'HOOK'
#!/bin/sh
# swd-progress-report: block the commit when STATUS.md is stale vs TODO.md.
# Installed by scripts/install-hooks.sh — edit that script, not this file.
set -u
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -f "$root/TODO.md" ] || exit 0
report="$root/scripts/report.py"
[ -f "$report" ] || exit 0

if [ ! -f "$root/STATUS.md" ]; then
    echo "swd-progress-report: STATUS.md is missing." >&2
    echo "  cd $root && python3 scripts/report.py --todo . && git add STATUS.md" >&2
    exit 1
fi

if ! python3 "$report" --todo "$root" --check >&2; then
    echo "swd-progress-report: STATUS.md is stale against TODO.md." >&2
    echo "  cd $root && python3 scripts/report.py --todo . && git add STATUS.md" >&2
    exit 1
fi
exit 0
HOOK

mv "$tmp" "$hook"
chmod +x "$hook"
echo "installed $hook (gates commits on STATUS.md being current)"
