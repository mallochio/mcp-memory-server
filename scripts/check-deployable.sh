#!/usr/bin/env bash
# Runs before `npm run deploy`. Refuses unless HEAD is clean, is the latest main on GitHub, and is signed off.
set -euo pipefail

fail() {
    echo "deploy: $1" >&2
    exit 1
}

[ -z "$(git status --porcelain)" ] || fail "commit or stash your changes first."
git fetch --quiet origin main || fail "could not fetch main from GitHub."
sha=$(git rev-parse HEAD)
[ "$sha" = "$(git rev-parse FETCH_HEAD)" ] || fail "HEAD is not the latest main on GitHub. Push it, or pull, first."

repo=$(git config remote.origin.url | sed -E 's#^.*github\.com[:/]##; s#\.git$##')
path="repos/$repo/commits/$sha/status"
# gh reads private repositories. The public API is enough for public ones.
status=$(gh api "$path" 2>/dev/null) || status=$(curl -fsS "https://api.github.com/$path") ||
    fail "could not read the sign-off for $sha. Sign in with 'gh auth login'."
node -e 'process.exit(JSON.parse(process.argv[1]).statuses.some(s => s.context === "signoff" && s.state === "success") ? 0 : 1)' "$status" ||
    fail "$sha is not signed off. Run 'just signoff' first."
