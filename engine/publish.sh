#!/usr/bin/env bash
# Publishes the engine's state folder as a one-commit `data` branch (the site reads it from there).
set -e
cd "$1"
echo '{"git":{"deploymentEnabled":false}}' > vercel.json
rm -rf .git
git init -q && git checkout -q -b data
git add -A -- . ':!.chain'
git -c user.name="defib-engine" -c user.email="engine@users.noreply.github.com" commit -qm "state $(date -u +%H:%M:%S)"
git push -qf "$PUSH_URL" data
