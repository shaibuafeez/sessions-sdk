// The whole thing for real, on a throwaway local network: publish the library and the example protocol, then
// approve, charge, hit every limit, pause, resume, revoke. Play SUI only.
//
//   sui start --with-faucet --force-regenesis      (in another terminal, sui 1.82.3 or newer)
//   npm run test:local
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { createHash } from 'node:crypto';
import { normalizeSuiAddress, toBase64 } from '@mysten/sui/utils';
import { defineApp, memoryStore, newSessionKey } from '../dist/index.js';
import { fingerprint } from '../dist/app.js';

const RPC = process.env.LOCAL_RPC ?? 'http://127.0.0.1:9000', FAUCET = process.env.LOCAL_FAUCET ?? 'http://127.0.0.1:9123';
const SUI_BIN = process.env.SUI_BIN ?? 'sui';
const SUI = '0x2::sui::SUI', ONE = 1_000_000_000n;
const step = (s) => console.log(`ok  ${s}`);

const owner = new Ed25519Keypair(), publisher = new Ed25519Keypair(), stranger = new Ed25519Keypair();
const { key: biller } = newSessionKey();
const shop = new Ed25519Keypair().toSuiAddress();
for (const k of [owner, publisher, stranger, biller]) {
  const r = await fetch(`${FAUCET}/v2/gas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ FixedAmountRequest: { recipient: k.toSuiAddress() } }) });
  assert.ok(r.ok, `faucet ${r.status}`);
}

// A stand-in app config just to borrow the client and `execute`.
const boot = defineApp({ package: '0x2', module: 'coin', coinType: SUI, network: 'localnet', sessions: { package: '0x2', registry: '0x6' } }, { grpcUrl: RPC });
const client = boot.net.client;
const balance = async (a) => BigInt((await client.getBalance({ owner: a, coinType: SUI })).balance.balance);
await new Promise((r) => setTimeout(r, 2500));

// 1. Publish the library and the example protocol as one package.
const built = JSON.parse(execFileSync(SUI_BIN, ['move', 'build', '--dump-bytecode-as-base64', '--with-unpublished-dependencies', '--path', new URL('../move/example', import.meta.url).pathname], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
const ptx = new Transaction(); ptx.setSender(publisher.toSuiAddress());
const cap = ptx.publish({ modules: built.modules, dependencies: built.dependencies });
ptx.transferObjects([cap], publisher.toSuiAddress());
const pres = await client.signAndExecuteTransaction({ transaction: ptx, signer: publisher, include: { effects: true, objectTypes: true } });
assert.equal(pres.Transaction?.effects?.status.success, true, JSON.stringify(pres.FailedTransaction?.status ?? pres.Transaction?.effects?.status));
await client.waitForTransaction({ digest: pres.Transaction.digest });
const types = pres.Transaction.objectTypes ?? {};
const changed = pres.Transaction.effects.changedObjects;
const pkg = changed.find((o) => o.outputState === 'PackageWrite').objectId;
const registry = Object.entries(types).find(([, t]) => /::session::Registry$/.test(t))[0];
step(`published the sessions library and the subscription example`);

// The whole client config: your package, your module. The app type and the open function follow the standard.
const store = memoryStore();
const app = defineApp({ package: pkg, module: 'subscription', coinType: SUI, network: 'localnet', sessions: { package: pkg, registry } }, { grpcUrl: RPC, store });
const send = (tx, signer) => app.execute(tx, signer);
const fails = async (p, why) => { await assert.rejects(p, why); };

// 2. The owner approves once: at most 1 SUI a charge, 2 SUI a week, for two weeks, payable to the shop only. The same
//    signature moves one week's 2 SUI into their address balance, not the 4 the session could spend in all.
const ownerFunds = async () => BigInt((await client.getBalance({ owner: owner.toSuiAddress(), coinType: SUI })).balance.addressBalance);
const plan = { owner: owner.toSuiAddress(), agent: biller.toSuiAddress(), maxSpend: ONE, perWindow: 2n * ONE, days: 14, label: 'Shop plan', extra: (tx) => [tx.pure.address(shop)] };
// A session worth more than the wallet holds is refused before anything is built.
const huge = { ...plan, perWindow: 10n ** 9n * ONE };
assert.ok((await app.funding(huge)).short > 0n);
await assert.rejects(app.openTx(huge), /needs .* in the address balance, but the wallet can put in/);
assert.deepEqual(await app.funding(plan), { target: 2n * ONE, lifetimeCap: 4n * ONE, inAddressBalance: 0n, moving: 2n * ONE, short: 0n, cap: 4n * ONE });   // cap: deprecated alias of lifetimeCap
step('a session worth more than the wallet holds is refused before signing');
await send(await app.openTx(plan), owner);
let s = await app.session(owner.toSuiAddress(), biller.toSuiAddress());
assert.ok(s && s.state === 'on' && s.maxSpend === ONE && s.allowance);
assert.equal((await app.sessions(owner.toSuiAddress())).length, 1);
assert.equal(await ownerFunds(), 2n * ONE);
step('the owner approved once; one week\'s 2 SUI moved into their address balance, not all 4');

const charge = (session, amount, { raw = false } = {}) => {
  const tx = new Transaction();
  const args = raw
    ? [tx.object(session.id), tx.object(session.allowance.id), tx.withdrawal({ from: 'allowance', allowance: session.allowance.id, funder: session.owner, amount, type: SUI })]
    : null;
  if (args) tx.moveCall({ target: `${pkg}::subscription::charge`, typeArguments: [SUI], arguments: [...args, tx.object.clock()] });
  else app.call(tx, session, 'charge', amount);
  return tx;
};

const fundsAtStart = await ownerFunds();

// 3. The session key charges. The money goes to the shop; the key never holds it.
await assert.rejects(app.act({ signer: biller, fn: 'charge', amount: ONE / 2n }), /Pass owner/);
const order = { signer: biller, owner: owner.toSuiAddress(), fn: 'charge', amount: ONE / 2n, requestId: 'shop-charge-0001' };
const first = await app.act(order);
assert.equal(await balance(shop), ONE / 2n);
// Conservation: what left the owner's address balance is exactly what the payee received. None went to the key.
assert.equal(await ownerFunds(), fundsAtStart - ONE / 2n);
step('the session key charged 0.5 SUI; it landed with the payee');
// A retry with the same request id returns the first charge and charges nothing.
assert.equal(await app.act(order), first);
await assert.rejects(app.act({ ...order, amount: ONE / 4n }), /different action/);
assert.equal(await balance(shop), ONE / 2n);
step('a retried request id charges once');

// A charge cut off after it was signed and recorded, before it reached Sui (a crash, a dropped connection). The retry
// finds it is not on chain and sends the same signed bytes; a second retry finds it on chain. It charges once.
const cut = { ...order, amount: ONE / 4n, requestId: 'shop-charge-0002' };
const ctx = new Transaction(); ctx.setSender(biller.toSuiAddress());
const cexpires = BigInt((await client.getCurrentSystemState()).systemState.epoch) + 1n;
ctx.setExpiration({ Epoch: String(cexpires) });
app.call(ctx, s, 'charge', cut.amount);
const cbytes = await ctx.build({ client });
const { signature: csig } = await biller.signTransaction(cbytes);
const cdigest = await Transaction.from(cbytes).getDigest();
const hex = (x) => createHash('sha256').update(x).digest('hex');
const ckey = `act/${hex(`${normalizeSuiAddress(pkg)}::subscription::Subscription:${owner.toSuiAddress()}:${biller.toSuiAddress()}:${cut.requestId}`)}`;
await store.put(ckey, { state: 'pending', digest: cdigest, print: await fingerprint('charge', cut.amount), bytes: toBase64(cbytes), signature: csig, expires: String(cexpires) });
assert.equal(await app.act(cut), cdigest);
assert.equal(await app.act(cut), cdigest);
assert.equal(await balance(shop), ONE / 2n + ONE / 4n);
step('a charge cut off before it reached Sui is finished by the retry, once');

// 4. Every limit holds, on the chain, not just in this client.
assert.throws(() => app.spendArgs(new Transaction(), s, 2n * ONE), /at most/);
await fails(send(charge(s, ONE + 1n, { raw: true }), biller), /abort code: 4.*session::spend/s);
step('a charge over the per-spend cap is refused by the chain');
await fails(send(charge(s, ONE / 4n), stranger), /not the spender|abort code: 2/);
await fails(send(charge(s, ONE / 4n), owner), /not the spender|abort code: 2/);
step('a stranger, and the owner acting as the key, are refused');
await send(charge(s, ONE), biller);
await fails(send(charge(s, ONE), biller), /allowance|rate|limit|reservation|abort/i);
await send(charge(s, ONE / 4n), biller);
assert.equal(await balance(shop), 2n * ONE);
await fails(send(charge(s, 1n), biller), /allowance|rate|limit|reservation|abort/i);
assert.equal(await ownerFunds(), fundsAtStart - 2n * ONE);
step('the weekly limit holds to the last unit (2 SUI paid, then nothing)');

// The week's money is spent. The owner adds the next week's with one signature of their own.
assert.equal(await ownerFunds(), 0n);
await send(await app.topUpTx({ owner: owner.toSuiAddress(), upTo: 2n * ONE }), owner);
assert.equal(await ownerFunds(), 2n * ONE);
step('the owner tops up the next week with one signature');

// 5. The owner's controls.
await fails(send((() => { const tx = app.manageTx(s, 'pause'); tx.setSender(biller.toSuiAddress()); return tx; })(), biller), /abort code: 1.*session::pause/s);
const again = await app.openTx({ owner: owner.toSuiAddress(), agent: biller.toSuiAddress(), maxSpend: ONE, perWindow: 2n * ONE, days: 1, label: 'Second plan', extra: (tx) => [tx.pure.address(shop)] });
await send(again, owner);
const two = (await app.sessions(owner.toSuiAddress(), biller.toSuiAddress()));
assert.equal(two.length, 2);
const fresh = two[0];
assert.notEqual(fresh.id, s.id);
await send(app.manageTx(fresh, 'pause'), owner);
await fails(send(charge(fresh, ONE / 4n), biller), /abort code: 3.*session::spend/s);
await send(app.manageTx(fresh, 'resume'), owner);
await send(app.manageTx(fresh, { maxSpend: ONE / 4n }), owner);
await fails(send(charge(fresh, ONE / 2n, { raw: true }), biller), /abort code: 4.*session::spend/s);
await send(charge(fresh, ONE / 4n), biller);
step('pause stops it, resume restores it, the owner lowers the cap');
// One session cannot draw on another's allowance.
await fails(send((() => { const tx = new Transaction(); tx.moveCall({ target: `${pkg}::subscription::charge`, typeArguments: [SUI], arguments: [tx.object(s.id), tx.object(fresh.allowance.id), tx.withdrawal({ from: 'allowance', allowance: fresh.allowance.id, funder: owner.toSuiAddress(), amount: ONE / 8n, type: SUI }), tx.object.clock()] }); return tx; })(), biller), /abort code: 5.*session::spend/s);
step('a session cannot spend another session\'s allowance');
await send(app.manageTx(fresh, 'revoke'), owner);
const after = (await app.sessions(owner.toSuiAddress(), biller.toSuiAddress())).find((x) => x.id === fresh.id);
assert.equal(after.state, 'revoked');
assert.equal(await app.session(owner.toSuiAddress(), biller.toSuiAddress()).then((x) => x?.id), s.id);
assert.equal(await balance(shop), 2n * ONE + ONE / 4n);
step('revoke ends it for good; the shop holds exactly what was charged');
console.log('\nall local end-to-end checks passed');
