#!/usr/bin/env bash
# Pull gamerpaddy/PCB-RevEng into our fork:
#   upstream/main → origin/main (fast-forward mirror) → merged into `housecontrol`.
# Stops (no push) if the merge conflicts or the working tree is dirty.
# Our features live in separate js/hc-*.js files + a few <script> lines in index.html,
# so conflicts should be rare (usually only the index.html script block).
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -n "$(git status --porcelain)" ]]; then echo "working tree not clean — commit or stash first"; exit 2; fi
git fetch -q upstream
git fetch -q origin
new=$(git rev-list --count housecontrol..upstream/main)
if [[ "$new" == 0 ]]; then echo "already up to date with upstream ($(git rev-parse --short upstream/main))"; exit 0; fi
echo "upstream has $new new commit(s):"; git log --oneline housecontrol..upstream/main | head -20
git push -q origin upstream/main:refs/heads/main
git checkout -q housecontrol
if ! git merge --no-edit -q upstream/main; then
  echo "MERGE CONFLICT — resolve, then: git commit && git push origin housecontrol"; git status --short; exit 1
fi
for f in js/hc-*.js; do node --check "$f"; done
git push -q origin housecontrol
echo "merged upstream $(git rev-parse --short upstream/main) into housecontrol and pushed"
