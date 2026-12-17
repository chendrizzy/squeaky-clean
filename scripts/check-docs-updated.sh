#!/usr/bin/env bash
# PR gate: a releasing PR that changes shipped code must also update CHANGELOG.md.
#
# Inputs (env, so it runs locally the same as in CI):
#   PR_TITLE      PR title
#   PR_BODY       PR body (escape hatch: a line "docs: not needed - <reason>")
#   PR_LABELS     comma- or newline-separated label names (escape hatch: no-docs-needed)
#   BASE_SHA      base commit; changed files = git diff --name-only BASE_SHA...HEAD
#   CHANGED_FILES optional newline list; replaces the git diff (used by the tests)
#
# Exit: 0 pass / not applicable, 1 docs missing.
set -uo pipefail

TITLE="${PR_TITLE-}"
BODY="${PR_BODY-}"
LABELS="${PR_LABELS-}"

# Same releasing types as TYPES_RE in .github/workflows/version-bump.yml
# (without its [release] suffix, which cannot survive a squash-merge).
RELEASING_RE='^(feat|fix|perf|revert)(\([^)]*\))?!?:|^(feat|fix|perf|revert)!(\([^)]*\))?:|^Revert "'

if ! printf '%s' "$TITLE" | grep -qiE "$RELEASING_RE"; then
  echo "OK: \"$TITLE\" is not a releasing type (feat/fix/perf/revert); no CHANGELOG entry required."
  exit 0
fi

if printf '%s\n' "$LABELS" | tr ',' '\n' | grep -qxE '[[:space:]]*no-docs-needed[[:space:]]*' \
  || printf '%s\n' "$BODY" | grep -qiE '^[[:space:]]*docs: not needed'; then
  echo "OK: docs check waived (label no-docs-needed or a 'docs: not needed' line in the PR body)."
  exit 0
fi

if [ -n "${CHANGED_FILES+x}" ]; then
  FILES="$CHANGED_FILES"
elif [ -n "${BASE_SHA-}" ]; then
  FILES=$(git diff --name-only "$BASE_SHA"...HEAD) || { echo "error: git diff failed" >&2; exit 2; }
else
  echo "error: set BASE_SHA (or CHANGED_FILES)" >&2
  exit 2
fi

# Shipped code = src/ minus tests. shortcut: any src/ change counts, even a comment-only one; use the waiver then.
SRC=$(printf '%s\n' "$FILES" | grep -E '^src/' | grep -vE '^src/(__tests__|test)/|\.(test|spec)\.[cm]?[jt]sx?$' || true)
if [ -z "$SRC" ]; then
  echo "OK: no non-test files under src/ changed."
  exit 0
fi

if printf '%s\n' "$FILES" | grep -qx 'CHANGELOG.md'; then
  echo "OK: CHANGELOG.md is updated."
  exit 0
fi

MSG="This PR (\"$TITLE\") ships code under src/ but does not change CHANGELOG.md. Add an entry under '## [Unreleased]' (Added/Changed/Fixed), and update README.md or docs/cli-reference.md if commands, flags or visible behaviour changed. If no docs are needed, add the label 'no-docs-needed' or put the line 'docs: not needed - <reason>' in the PR body."
if [ -n "${GITHUB_ACTIONS-}" ]; then echo "::error::$MSG"; else echo "error: $MSG" >&2; fi
echo "Changed src files:" >&2; printf '%s\n' "$SRC" | head -10 >&2
exit 1
