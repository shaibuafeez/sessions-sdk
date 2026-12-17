#!/bin/bash
# Upgrade the yosuku_sessions library to the code in move/sessions (version 2: the version floor), then point the SDK's
# library calls at the new version. Types keep the first version's address, as Sui keeps them.
#   bash scripts/upgrade.sh mainnet --check   build and simulate only. Nothing is signed or sent.
#   bash scripts/upgrade.sh mainnet           sign with the Sui CLI wallet that holds the upgrade capability, and send
#   bash scripts/upgrade.sh mainnet --yes     the same, without the y/N question (for a shell that cannot answer it)
# Signing is `sui keytool sign`, offline, so the key never leaves the CLI's keystore. The network calls are
# scripts/upgrade.mjs, so a CLI older than the network's protocol still works.
set -euo pipefail
NET="${1:-}"
MODE="${2:-}"
if [ "$NET" != "mainnet" ] && [ "$NET" != "testnet" ]; then echo "Usage: bash scripts/upgrade.sh mainnet|testnet [--check|--yes]"; exit 1; fi
SUI_BIN="${SUI_BIN:-$HOME/.local/share/suiup/binaries/mainnet/sui-v1.82.3}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$ROOT/deployments/$NET.json" ]; then echo "Not published on $NET yet. Use scripts/deploy.sh. Nothing was sent."; exit 1; fi
WORK="$(mktemp -d "$ROOT/.upgrade.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

echo "Running the Move tests first..."
(cd "$ROOT/move/example" && "$SUI_BIN" move test 2>&1 | grep -E "Test result|FAIL|error" ) || { echo "Tests did not pass. Nothing was sent."; exit 1; }

echo "Building the new version..."
(cd "$ROOT/move/sessions" && "$SUI_BIN" move build --dump-bytecode-as-base64 -e "$NET" 2>/dev/null > "$WORK/bytecode.json") \
  || { echo "Build failed. Nothing was sent."; exit 1; }

SENDER="$("$SUI_BIN" client active-address 2>/dev/null | tail -1)"
echo "Simulating the upgrade on $NET..."
node "$ROOT/scripts/upgrade.mjs" plan "$NET" "$SENDER" "$WORK/bytecode.json" "$WORK/tx.b64"
if [ "$MODE" = "--check" ]; then echo "Simulation only. Nothing was signed or sent."; exit 0; fi

if [ "$MODE" != "--yes" ]; then
  if [ ! -t 0 ]; then echo "To send it, run again with --yes: bash scripts/upgrade.sh $NET --yes. Nothing was sent."; exit 0; fi
  read -r -p "Upgrade yosuku_sessions on $NET now? It spends the gas above from the CLI's active wallet. [y/N] " OK || OK=""
  if [ "$OK" != "y" ] && [ "$OK" != "Y" ]; then echo "Nothing was sent."; exit 0; fi
fi
SIG="$("$SUI_BIN" keytool sign --address "$SENDER" --data "$(cat "$WORK/tx.b64")" --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["suiSignature"])')"
node "$ROOT/scripts/upgrade.mjs" send "$NET" "$WORK/tx.b64" "$SIG"

cd "$ROOT" && npm run build >/dev/null && node --test test/unit.test.mjs 2>&1 | grep -E "^# (pass|fail)"
echo "Library calls now go to the new version. Release the SDK (0.5.0) so apps pick it up."
