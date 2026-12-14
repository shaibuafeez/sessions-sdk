#!/bin/bash
# Publish the yosuku_sessions library with the Sui CLI's own wallet, then record its ids in the SDK.
#   bash scripts/deploy.sh mainnet        (or testnet)
# It signs one transaction with the CLI's active address and spends that wallet's SUI for gas.
set -euo pipefail
NET="${1:-}"
if [ "$NET" != "mainnet" ] && [ "$NET" != "testnet" ]; then echo "Usage: bash scripts/deploy.sh mainnet|testnet"; exit 1; fi
SUI_BIN="${SUI_BIN:-$HOME/.local/share/suiup/binaries/mainnet/sui-v1.82.3}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/deployments"
mkdir -p "$OUT"
if [ -f "$OUT/$NET.json" ]; then echo "Already published on $NET (deployments/$NET.json). Nothing was sent."; exit 1; fi

cd "$ROOT/move/sessions"
echo "Running the Move tests first..."
(cd "$ROOT/move/example" && "$SUI_BIN" move test 2>&1 | grep -E "Test result|FAIL|error" ) || { echo "Tests did not pass. Nothing was sent."; exit 1; }

echo "Publishing yosuku_sessions on $NET..."
"$SUI_BIN" client --client.env "$NET" publish --gas-budget 1500000000 --json > "$OUT/$NET.raw.json" 2> "$OUT/$NET.err.txt" || { echo "Publish failed:"; tail -5 "$OUT/$NET.err.txt"; exit 1; }

python3 - "$NET" "$OUT" "$ROOT" <<'EOF'
import json, sys, re, datetime
net, out, root = sys.argv[1:4]
raw = open(f'{out}/{net}.raw.json').read()
d = json.loads(raw[raw.index('{'):])
if d['effects']['status']['status'] != 'success':
    print('The transaction failed on chain:', d['effects']['status']); sys.exit(1)
ch = d['objectChanges']
pkg = next(c['packageId'] for c in ch if c['type'] == 'published')
reg = next(c['objectId'] for c in ch if c['type'] == 'created' and c['objectType'].endswith('::session::Registry'))
cap = next(c['objectId'] for c in ch if c['type'] == 'created' and c['objectType'].endswith('::package::UpgradeCap'))
g = d['effects']['gasUsed']
rec = {'network': net, 'package': pkg, 'registry': reg, 'upgradeCap': cap, 'transaction': d['digest'],
       'publishedAt': datetime.datetime.utcnow().isoformat() + 'Z',
       'netGasSui': (int(g['computationCost']) + int(g['storageCost']) - int(g['storageRebate'])) / 1e9,
       'note': 'Upgradeable by the holder of upgradeCap. Not independently audited.'}
json.dump(rec, open(f'{out}/{net}.json', 'w'), indent=2)
p = f'{root}/src/app.ts'; s = open(p).read()
new, n = re.subn(rf"{net}: (null|\{{[^}}]*\}})", f"{net}: {{ package: '{pkg}', registry: '{reg}' }}", s, count=1)
assert n == 1, 'could not record the ids in src/app.ts'
open(p, 'w').write(new)
print(f"\nPublished on {net}.\n  package   {pkg}\n  registry  {reg}\n  tx        {d['digest']}\n  gas       {rec['netGasSui']:.4f} SUI")
EOF
rm -f "$OUT/$NET.raw.json" "$OUT/$NET.err.txt"
cd "$ROOT" && npm run build >/dev/null && node --test test/unit.test.mjs 2>&1 | grep -E "^# (pass|fail)"
echo "The SDK now knows the $NET address, so defineApp needs no sessions field on $NET."
