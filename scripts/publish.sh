#!/bin/bash
# Publish @yosuku/sessions. The npm token is never typed into a command and never stored in the repo:
# it lives in ~/.yosuku-npm-token (owner-only), is loaded into NPM_TOKEN for this one process, and npm reads it
# through a config that holds only the ${NPM_TOKEN} reference.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FILE="$HOME/.yosuku-npm-token"
NPM_TOKEN="$(grep -o 'npm_[A-Za-z0-9]*' "$FILE" 2>/dev/null | head -1 || true)"
if [ -z "$NPM_TOKEN" ]; then echo "No npm token in $FILE. Paste the token into that file, save, and run this again."; exit 1; fi
export NPM_TOKEN
CFG="$(mktemp)"; trap 'rm -f "$CFG"' EXIT
echo '//registry.npmjs.org/:_authToken=${NPM_TOKEN}' > "$CFG"
cd "$ROOT"
echo "Publishing as: $(npm whoami --userconfig "$CFG" 2>&1 | tail -1)"
npm publish --userconfig "$CFG" 2>&1 | grep -v 'npm notice [0-9.]*k\{0,1\}B ' 
echo "On npm now: $(npm view @yosuku/sessions version 2>&1 | tail -1)"
