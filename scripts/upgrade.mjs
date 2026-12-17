// The two network halves of scripts/upgrade.sh. Signing is the Sui CLI's (keytool sign), so no key passes through here.
//   node scripts/upgrade.mjs plan <net> <sender> <bytecode.json> <out.b64>   build + simulate; write the unsigned bytes
//   node scripts/upgrade.mjs send <net> <bytes.b64> <signature>              send, then record the new version
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const [mode, net, ...rest] = process.argv.slice(2);
if (!['plan', 'send'].includes(mode) || !['mainnet', 'testnet'].includes(net)) { console.error('Usage: see the top of this file.'); process.exit(1); }
const client = new SuiGrpcClient({ network: net, baseUrl: `https://fullnode.${net}.sui.io:443` });
const dep = JSON.parse(readFileSync(join(ROOT, 'deployments', `${net}.json`), 'utf8'));
const pub = readFileSync(join(ROOT, 'move', 'sessions', 'Published.toml'), 'utf8');
const section = pub.split(`[published.${net}]`)[1]?.split('\n[')[0] ?? '';
const field = (k) => section.match(new RegExp(`^${k} = "?([^"\\n]+)"?`, 'm'))?.[1];
const CAP = field('upgrade-capability'), AT = field('published-at');
if (!CAP || !AT) { console.error(`move/sessions/Published.toml has no ${net} entry. Nothing was sent.`); process.exit(1); }
const gas = (g) => (Number(g.computationCost) + Number(g.storageCost) - Number(g.storageRebate)) / 1e9;
const ownerOf = (o) => typeof o === 'string' ? o : o?.AddressOwner ?? o?.address ?? (o?.$kind ? (typeof o[o.$kind] === 'string' ? o[o.$kind] : o[o.$kind]?.address) : undefined);

if (mode === 'plan') {
  const [sender, bytecodeFile, out] = rest;
  const cap = (await client.getObject({ objectId: CAP })).object;
  if (ownerOf(cap.owner) !== sender) { console.error('The Sui CLI\'s active address does not hold this package\'s upgrade capability. Switch to that wallet (sui client switch --address ...). Nothing was sent.'); process.exit(1); }
  const b = JSON.parse(readFileSync(bytecodeFile, 'utf8'));
  const make = (budget) => {
    const tx = new Transaction();
    tx.setSender(sender);
    if (budget) tx.setGasBudget(budget);
    const ticket = tx.moveCall({ target: '0x2::package::authorize_upgrade', arguments: [tx.object(CAP), tx.pure.u8(0), tx.pure.vector('u8', b.digest)] });
    const receipt = tx.upgrade({ modules: b.modules, dependencies: b.dependencies, package: AT, ticket });
    tx.moveCall({ target: '0x2::package::commit_upgrade', arguments: [tx.object(CAP), receipt] });
    return tx;
  };
  // First the cost, from a simulation that picks no gas; then the real transaction, with a budget 10% over it.
  const r = await client.simulateTransaction({ transaction: make(), include: { effects: true } });
  const eff = (r.Transaction ?? r.FailedTransaction)?.effects;
  if (!eff?.status?.success) { console.error('The simulation failed. Nothing was sent:', JSON.stringify(eff?.status ?? r)); process.exit(1); }
  const g = eff.gasUsed;
  const budget = (BigInt(g.computationCost) + BigInt(g.storageCost)) * 11n / 10n;
  console.log(`  simulation: success (the new code is compatible with ${AT.slice(0, 10)}...)`);
  console.log(`  gas: about ${gas(g).toFixed(4)} SUI; the wallet needs ${(Number(budget) / 1e9).toFixed(2)} SUI to start it`);
  const bal = await client.getBalance({ owner: sender });
  const have = BigInt(bal.balance?.balance ?? bal.balance?.totalBalance ?? 0);
  if (have < budget) { console.error(`  The wallet holding the upgrade capability has ${(Number(have) / 1e9).toFixed(2)} SUI. Add at least ${(Number(budget - have) / 1e9 + 0.01).toFixed(2)} SUI to it first. Nothing was sent.`); process.exit(1); }
  const bytes = await make(budget).build({ client });
  writeFileSync(out, Buffer.from(bytes).toString('base64'));
} else {
  const [bytesFile, signature] = rest;
  const bytes = Buffer.from(readFileSync(bytesFile, 'utf8').trim(), 'base64');
  const r = await client.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true, objectTypes: true } });
  const t = r.Transaction ?? r.FailedTransaction;
  if (!t?.effects?.status?.success) { console.error('The upgrade failed on chain:', JSON.stringify(t?.effects?.status ?? r)); process.exit(1); }
  await client.waitForTransaction({ digest: t.digest });
  const pkg = (t.effects.changedObjects ?? []).find((o) => o.idOperation === 'Created' && t.objectTypes?.[o.objectId] === 'package')?.objectId;
  if (!pkg) { console.error(`Upgraded (${t.digest}), but the new package id was not found in its effects. Record it by hand from the explorer.`); process.exit(1); }
  const version = Number(field('version') ?? 1) + 1;
  Object.assign(dep, { publishedAt: pkg, version, upgradeTransaction: t.digest, upgradedAt: new Date().toISOString(), upgradeGasSui: gas(t.effects.gasUsed) });
  writeFileSync(join(ROOT, 'deployments', `${net}.json`), JSON.stringify(dep, null, 2) + '\n');
  const newSection = section.replace(/^published-at = .*$/m, `published-at = "${pkg}"`).replace(/^version = .*$/m, `version = ${version}`);
  writeFileSync(join(ROOT, 'move', 'sessions', 'Published.toml'), pub.replace(section, newSection));
  const appFile = join(ROOT, 'src', 'app.ts');
  const app = readFileSync(appFile, 'utf8');
  const next = app.replace(new RegExp(`${net}: \\{[^}]*\\}`), `${net}: { package: '${dep.package}', registry: '${dep.registry}', publishedAt: '${pkg}' }`);
  if (next === app) { console.error('Could not record the new version in src/app.ts. Add publishedAt by hand.'); process.exit(1); }
  writeFileSync(appFile, next);
  console.log(`\nUpgraded on ${net} to version ${version}.\n  types (first version)  ${dep.package}\n  calls (new version)    ${pkg}\n  tx                     ${t.digest}\n  gas                    ${gas(t.effects.gasUsed).toFixed(4)} SUI`);
}
