// The whole thing for real, on a throwaway local network: publish the library and the example protocol, then
// approve, charge, hit every limit, pause, resume, revoke. Play SUI only.
//
//   sui start --with-faucet --force-regenesis --with-graphql   (in another terminal, sui 1.82.3 or newer, and Postgres)
//   npm run test:local
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { createHash } from 'node:crypto';
import { fromBase64, normalizeSuiAddress, toBase64 } from '@mysten/sui/utils';
import { defineApp, gasSponsor, memoryStore, newSessionKey, signInRequest, readSignIn, qrCode } from '../dist/index.js';
import { fingerprint, openedBy } from '../dist/app.js';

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
//    The CLI reads the framework from its active network, so it gets its own config that names this one, whatever yours says.
const cli = mkdtempSync(join(tmpdir(), 'ys-cli-'));
writeFileSync(join(cli, 'sui.keystore'), '[]');
writeFileSync(join(cli, 'client.yaml'), `keystore:\n  File: ${join(cli, 'sui.keystore')}\nenvs:\n  - alias: local\n    rpc: "${RPC}"\nactive_env: local\nactive_address: ~\n`);
const built = JSON.parse(execFileSync(SUI_BIN, ['move', '--client.config', join(cli, 'client.yaml'), 'build', '-e', 'testnet', '--dump-bytecode-as-base64', '--with-unpublished-dependencies', '--path', new URL('../move/example', import.meta.url).pathname], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
rmSync(cli, { recursive: true, force: true });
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
await fails(send(charge(s, ONE + 1n, { raw: true }), biller), /the amount is over the session's per-spend cap \(abort code: 4, in session::spend\)/);
step('a charge over the per-spend cap is refused by the chain');
await fails(send(charge(s, ONE / 4n), stranger), /abort code: 2,|not this allowance's spender/);
await fails(send(charge(s, ONE / 4n), owner), /abort code: 2,|not this allowance's spender/);
step('a stranger, and the owner acting as the key, are refused');
await send(charge(s, ONE), biller);
await fails(send(charge(s, ONE), biller), /Refused by the chain's own simulation; nothing was signed: (over this window's limit|the address balance holds less)/);
await send(charge(s, ONE / 4n), biller);
assert.equal(await balance(shop), 2n * ONE);
await fails(send(charge(s, 1n), biller), /Refused by the chain's own simulation; nothing was signed: (over this window's limit|the address balance holds less)/);
assert.equal(await ownerFunds(), fundsAtStart - 2n * ONE);
step('the weekly limit holds to the last unit (2 SUI paid, then nothing)');

// The week's money is spent. The owner adds the next week's with one signature of their own.
assert.equal(await ownerFunds(), 0n);
await send(await app.topUpTx({ owner: owner.toSuiAddress(), upTo: 2n * ONE }), owner);
assert.equal(await ownerFunds(), 2n * ONE);
step('the owner tops up the next week with one signature');

// 5. The owner's controls.
await fails(send((() => { const tx = app.manageTx(s, 'pause'); tx.setSender(biller.toSuiAddress()); return tx; })(), biller), /only the owner can do this \(abort code: 1, in session::pause\)/);
const again = await app.openTx({ owner: owner.toSuiAddress(), agent: biller.toSuiAddress(), maxSpend: ONE, perWindow: 2n * ONE, days: 1, label: 'Second plan', extra: (tx) => [tx.pure.address(shop)] });
await send(again, owner);
const two = (await app.sessions(owner.toSuiAddress(), biller.toSuiAddress()));
assert.equal(two.length, 2);
const fresh = two[0];
assert.notEqual(fresh.id, s.id);
await send(app.manageTx(fresh, 'pause'), owner);
await fails(send(charge(fresh, ONE / 4n), biller), /the session is paused \(abort code: 3, in session::spend\)/);
await send(app.manageTx(fresh, 'resume'), owner);
await send(app.manageTx(fresh, { maxSpend: ONE / 4n }), owner);
await fails(send(charge(fresh, ONE / 2n, { raw: true }), biller), /the amount is over the session's per-spend cap \(abort code: 4, in session::spend\)/);
await send(charge(fresh, ONE / 4n), biller);
step('pause stops it, resume restores it, the owner lowers the cap');
// One session cannot draw on another's allowance.
await fails(send((() => { const tx = new Transaction(); tx.moveCall({ target: `${pkg}::subscription::charge`, typeArguments: [SUI], arguments: [tx.object(s.id), tx.object(fresh.allowance.id), tx.withdrawal({ from: 'allowance', allowance: fresh.allowance.id, funder: owner.toSuiAddress(), amount: ONE / 8n, type: SUI }), tx.object.clock()] }); return tx; })(), biller), /abort code: 5, in session::spend/);
step('a session cannot spend another session\'s allowance');
await send(app.manageTx(fresh, 'revoke'), owner);
const after = (await app.sessions(owner.toSuiAddress(), biller.toSuiAddress())).find((x) => x.id === fresh.id);
assert.equal(after.state, 'revoked');
assert.equal(await app.session(owner.toSuiAddress(), biller.toSuiAddress()).then((x) => x?.id), s.id);
assert.equal(await balance(shop), 2n * ONE + ONE / 4n);
step('revoke ends it for good; the shop holds exactly what was charged');
assert.throws(() => app.manageTx(fresh, 'revok'), /action is 'pause', 'resume', 'revoke' or \{ maxSpend \}/);
assert.throws(() => app.manageTx(null, 'revoke'), /No session to manage/);
step('a mistyped action, or no session, builds nothing (it never just pauses)');

// 6. Found in review 6: charges from one key, at once or after a cut-off, are each their own transaction.
const wallet = async () => {
  const kp = new Ed25519Keypair();
  const r = await fetch(`${FAUCET}/v2/gas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ FixedAmountRequest: { recipient: kp.toSuiAddress() } }) });
  assert.ok(r.ok, `faucet ${r.status}`);
  for (let i = 0; i < 40 && (await balance(kp.toSuiAddress())) === 0n; i++) await new Promise((res) => setTimeout(res, 250));
  return kp;
};
const payer = await wallet();
/** A new shop and a key with exactly one 2 SUI coin, as a bot's key usually has, and a session of up to 1 SUI a
 *  charge and 10 SUI a week. `keyFunds: 'address'` puts the key's SUI in its address balance instead; 'none' gives it none. */
async function shopWithKey(a = app, { keyFunds = 'coin', who = owner, perWindow = 10n * ONE, days = 7, fund = 10n * ONE } = {}) {
  const { key } = newSessionKey();
  const payee = new Ed25519Keypair().toSuiAddress();
  if (keyFunds !== 'none') {
    const tx = new Transaction(); tx.setSender(payer.toSuiAddress());
    const [c] = tx.splitCoins(tx.gas, [2n * ONE]);
    if (keyFunds === 'address') tx.moveCall({ target: '0x2::coin::send_funds', typeArguments: [SUI], arguments: [c, tx.pure.address(key.toSuiAddress())] });
    else tx.transferObjects([c], key.toSuiAddress());
    await send(tx, payer);
  }
  await send(await a.openTx({ owner: who.toSuiAddress(), agent: key.toSuiAddress(), maxSpend: ONE, perWindow, days, fund, ifShort: 'fund-part', extra: (t) => [t.pure.address(payee)] }), who);
  const pay = (amount, requestId) => a.act({ signer: key, owner: who.toSuiAddress(), fn: 'charge', amount, requestId });
  return { key, payee, pay };
}
{
  const { payee, pay } = await shopWithKey();
  const ds = await Promise.all(['order-0001', 'order-0002', 'order-0003'].map((id) => pay(ONE / 10n, id)));
  assert.equal(new Set(ds).size, 3);
  assert.equal(await balance(payee), 3n * ONE / 10n);
  step('three charges for the same amount at the same moment are three transactions, and the shop gets all three');
}
{
  // The connection drops on one send, after the charge was signed and recorded.
  let drop = false;
  const flaky = new Proxy(client, { get(t, k) { const v = Reflect.get(t, k, t); if (typeof v !== 'function') return v; return (...args) => { if (k === 'executeTransaction' && drop) { drop = false; return Promise.reject(new Error('socket hang up')); } return v.apply(t, args); }; } });
  const cutApp = defineApp({ package: pkg, module: 'subscription', coinType: SUI, network: 'localnet', sessions: { package: pkg, registry } }, { client: flaky, store: memoryStore() });
  const { payee, pay } = await shopWithKey(cutApp);
  drop = true;
  await assert.rejects(pay(ONE / 10n, 'order-A-0001'), /No answer from Sui .*socket hang up.*may still run.*Do not report it as failed/);
  const b = await pay(ONE / 10n, 'order-B-0001');
  const a = await pay(ONE / 10n, 'order-A-0001');
  assert.notEqual(a, b);
  assert.equal(await balance(payee), 2n * ONE / 10n);
  step('a charge cut off before Sui, then another for the same amount: the first is sent first, and both charge once');
}
{
  const { payee, pay } = await shopWithKey();
  const ds = await Promise.all([[ONE / 10n, 'p-000001'], [ONE / 5n, 'p-000002'], [ONE / 4n, 'p-000003']].map(([x, id]) => pay(x, id)));
  assert.equal(new Set(ds).size, 3);
  assert.equal(await balance(payee), ONE / 10n + ONE / 5n + ONE / 4n);
  step('three different charges from one key at once all go through, one after another');
}
{
  const { key, payee, pay } = await shopWithKey(app, { keyFunds: 'address' });
  assert.equal((await client.listCoins({ owner: key.toSuiAddress(), coinType: SUI })).objects.length, 0);
  const ds = await Promise.all(['ab-000001', 'ab-000002', 'ab-000003'].map((id) => pay(ONE / 10n, id)));
  assert.equal(new Set(ds).size, 3);
  assert.equal(await balance(payee), 3n * ONE / 10n);
  step('a key that keeps its SUI in its address balance charges too (0.5.0 refused it), several at once');
}
{
  // The owner's address balance already holds SUI: a top-up moves what it says, not the whole wallet.
  const w = await wallet(), W = w.toSuiAddress();
  const funds = async () => { const b = (await client.getBalance({ owner: W, coinType: SUI })).balance; return { addr: BigInt(b.addressBalance), coins: BigInt(b.coinBalance) }; };
  await send(await app.topUpTx({ owner: W, upTo: ONE / 2n }), w);
  assert.equal((await funds()).addr, ONE / 2n);
  await send(await app.topUpTx({ owner: W, upTo: 2n * ONE }), w);
  const after = await funds();
  assert.equal(after.addr, 2n * ONE);
  assert.ok(after.coins > 10n * ONE, `coins left: ${after.coins}`);
  step('a SUI top-up moves exactly what it says when the address balance already holds SUI');
}
{
  // Found in review 7: act() remembers the live session. Revoked and approved again, the same key must charge at once
  // in the same process, and right after a revoke it says so, as 0.5.0 did.
  const { key, payee, pay } = await shopWithKey();
  await pay(ONE / 10n, 'again-000001');
  const s = await app.session(owner.toSuiAddress(), key.toSuiAddress());
  await send(app.manageTx(s, 'revoke'), owner);
  await assert.rejects(pay(ONE / 10n, 'again-000002'), /This key has no live session with that wallet/);
  await send(await app.openTx({ owner: owner.toSuiAddress(), agent: key.toSuiAddress(), maxSpend: ONE, perWindow: 10n * ONE, days: 7, fund: 10n * ONE, ifShort: 'fund-part', extra: (t) => [t.pure.address(payee)] }), owner);
  for (const id of ['again-000003', 'again-000004']) await pay(ONE / 10n, id);
  assert.equal(await balance(payee), 3n * ONE / 10n);
  step('revoked, then approved again: the same key charges in the same process; in between it says there is no live session');
}
{
  // Finding the session: a few reads whatever the number of sessions, then none for the next charge.
  let calls = 0;
  const counting = new Proxy(client, { get(t, k) { const v = Reflect.get(t, k, t); if (typeof v !== 'function') return v; return (...args) => { calls++; return v.apply(t, args); }; } });
  const countApp = defineApp({ package: pkg, module: 'subscription', coinType: SUI, network: 'localnet', sessions: { package: pkg, registry } }, { client: counting, store: memoryStore() });
  const { pay } = await shopWithKey(countApp);
  for (let i = 0; i < 10; i++) await shopWithKey(countApp);
  calls = 0; await pay(ONE / 100n, 'count-000001'); const firstCalls = calls;
  calls = 0; await pay(ONE / 100n, 'count-000002'); const nextCalls = calls;
  assert.ok(firstCalls <= 14, `first charge: ${firstCalls} calls`);
  assert.ok(nextCalls < firstCalls, `next charge: ${nextCalls} calls`);
  step(`with ${(await countApp.sessions(owner.toSuiAddress())).length} sessions, a charge took ${firstCalls} calls, the next ${nextCalls}`);
}
{
  // A fresh owner: 2 SUI a week for two weeks, all 4 SUI moved in, so the money is there and only the limit says no.
  const { pay } = await shopWithKey(app, { who: await wallet(), perWindow: 2n * ONE, days: 14, fund: 'lifetime' });
  await pay(ONE, 'week-000001'); await pay(ONE, 'week-000002');
  await assert.rejects(pay(ONE / 10n, 'week-over-01'), /^Error: Refused by the chain's own simulation; nothing was signed: over this window's limit/);
  const broke = await shopWithKey(app, { who: await wallet(), perWindow: ONE, days: 7, fund: ONE });
  await broke.pay(ONE, 'drain-000001');
  await assert.rejects(broke.pay(ONE / 10n, 'drain-000002'), /Refused by the chain's own simulation; nothing was signed: (over|the address balance holds less)/);
  step('a refusal says what the chain said, in words');
}
{
  // The app pays the gas (0.8.0). The keys hold no SUI at all; the sponsor pays from its address balance.
  const config = { package: pkg, module: 'subscription', coinType: SUI, network: 'localnet', sessions: { package: pkg, registry } };
  const gasKey = new Ed25519Keypair(), G = gasKey.toSuiAddress();
  const gasLeft = async () => BigInt((await client.getBalance({ owner: G, coinType: SUI })).balance.addressBalance);
  const asked = [];
  const real = gasSponsor(config, { signer: gasKey, functions: ['charge'], maxGas: ONE / 100n, client, allow: (ask) => { asked.push(ask); return true; } });
  let mode = 'on';
  const sponsor = { address: real.address, sign: async (o) => { if (mode === 'off') throw new Error('503 from the gas server'); const signature = await real.sign(o); if (mode === 'pause') { mode = 'on'; await send(app.manageTx(await app.session(owner.toSuiAddress(), Transaction.from(o.bytes).getData().sender), 'pause'), owner); } return signature; } };
  let drop = false;
  const flaky = new Proxy(client, { get(t, k) { const v = Reflect.get(t, k, t); if (typeof v !== 'function') return v; return (...args) => { if (k === 'executeTransaction' && drop) { drop = false; return Promise.reject(new Error('socket hang up')); } return v.apply(t, args); }; } });
  const paidApp = defineApp(config, { client: flaky, store: memoryStore(), sponsor });
  const open = (o = {}) => shopWithKey(paidApp, { keyFunds: 'none', ...o });

  const poor = await open();
  await assert.rejects(poor.pay(ONE / 10n, 'gas-000001'), /nothing was signed/);
  // SUI in coins does not count: a simulation passes with it, and then Sui refuses the signed transaction.
  const coins = new Transaction(); coins.setSender(payer.toSuiAddress());
  coins.transferObjects([coins.splitCoins(coins.gas, [ONE])[0]], G);
  await send(coins, payer);
  assert.equal(await gasLeft(), 0n);
  await assert.rejects(poor.pay(ONE / 10n, 'gas-000001'), /has 0 MIST in its address balance and this needs \d+\. .*Nothing was signed/);
  const fundGas = new Transaction(); fundGas.setSender(payer.toSuiAddress());
  fundGas.moveCall({ target: '0x2::coin::send_funds', typeArguments: [SUI], arguments: [fundGas.splitCoins(fundGas.gas, [ONE])[0], fundGas.pure.address(G)] });
  await send(fundGas, payer);
  assert.equal(await gasLeft(), ONE);
  await poor.pay(ONE / 10n, 'gas-000001');
  assert.equal(await balance(poor.payee), ONE / 10n);
  step('a sponsor with no SUI: refused before anything is signed; once it has some, the same request goes through');

  const shops = [];
  for (let i = 0; i < 4; i++) shops.push(await open());
  const before = await gasLeft();
  const ds = await Promise.all(shops.flatMap((s, i) => [s.pay(ONE / 10n, `many-${i}-0001`), s.pay(ONE / 10n, `many-${i}-0002`)]));
  assert.equal(new Set(ds).size, 8);
  for (const s of shops) { assert.equal(await balance(s.payee), 2n * ONE / 10n); assert.equal(await balance(s.key.toSuiAddress()), 0n); }
  const cost = before - await gasLeft();
  assert.ok(cost > 0n && cost < ONE / 100n, `8 charges cost ${cost}`);
  assert.ok(ds.every((d) => asked.some((a) => a.digest === d && a.fn === 'charge' && a.amount === ONE / 10n && a.owner === normalizeSuiAddress(owner.toSuiAddress()))));
  step(`four keys with no SUI made eight charges at once; the app paid ${cost} MIST of gas for all of them`);

  // Cut off after both signed, and then the gas server goes down: the retry needs nothing more from it.
  const cutShop = await open();
  drop = true;
  await assert.rejects(cutShop.pay(ONE / 10n, 'paid-cut-0001'), /No answer from Sui/);
  mode = 'off';
  const asks = asked.length;
  const done = await cutShop.pay(ONE / 10n, 'paid-cut-0001');
  assert.equal(await cutShop.pay(ONE / 10n, 'paid-cut-0001'), done);
  assert.equal(asked.length, asks);
  assert.equal(await balance(cutShop.payee), ONE / 10n);
  // A new request while it is down: nothing is signed or recorded, and the same id works when it is back.
  await assert.rejects(cutShop.pay(ONE / 10n, 'paid-down-0001'), /The sponsor did not sign for the gas: 503 from the gas server.*nothing was spent/);
  mode = 'on';
  await cutShop.pay(ONE / 10n, 'paid-down-0001');
  assert.equal(await balance(cutShop.payee), 2n * ONE / 10n);
  step('a sponsored charge cut off before Sui is finished by the retry, once, with the gas server down');

  // Paused between the last check and the send: it fails on chain. Resumed, the same id pays at once, once, though the
  // two transactions differ in nothing but the attempt.
  const caught = await open();
  const cs = await paidApp.session(owner.toSuiAddress(), caught.key.toSuiAddress());
  mode = 'pause';
  await assert.rejects(caught.pay(ONE / 10n, 'caught-0001'), /failed on chain/);
  await send(app.manageTx(cs, 'resume'), owner);
  const paidOnce = await caught.pay(ONE / 10n, 'caught-0001');
  assert.equal(await caught.pay(ONE / 10n, 'caught-0001'), paidOnce);
  assert.equal(await balance(caught.payee), ONE / 10n);
  step('a sponsored charge that failed on chain is retried under the same id and charges once');

  // The key in a browser, the gas key on a server: only the bytes go out and only a signature comes back.
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    try { res.end(JSON.stringify({ signature: await real.sign({ bytes: fromBase64(JSON.parse(body).bytes) }) })); }
    catch (e) { res.statusCode = 403; res.end(JSON.stringify({ error: e.message })); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const web = defineApp(config, { client, store: memoryStore(), sponsor: { address: G, sign: async ({ bytes, signal }) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/gas`, { method: 'POST', body: JSON.stringify({ bytes: toBase64(bytes) }), signal });
    if (!r.ok) throw new Error(`the gas server said ${r.status}`);
    return (await r.json()).signature;
  } } });
  const webShop = await shopWithKey(web, { keyFunds: 'none' });
  await webShop.pay(ONE / 10n, 'web-000001');
  assert.equal(await balance(webShop.payee), ONE / 10n);
  server.close();
  step('a key in one place and the gas key behind an HTTP server: charged, and the key held no SUI');

  // What Sui would refuse is not paid for, and a paused session costs the sponsor nothing.
  const s1 = await paidApp.session(owner.toSuiAddress(), cutShop.key.toSuiAddress());
  await send(app.manageTx(s1, 'pause'), owner);
  const left = await gasLeft();
  await assert.rejects(cutShop.pay(ONE / 10n, 'paid-paused-01'), /no live session/);
  assert.equal(await gasLeft(), left);
  step('a paused session costs the sponsor nothing');
}
{
  // Sign in from another device (0.7.0). The device makes its own key and shows a QR code; the person's phone opens the
  // approve page, which reads the key from the link and asks their wallet to sign openTx; the device waits on chain.
  const { key } = newSessionKey();
  const payee = new Ed25519Keypair().toSuiAddress();
  const fund = new Transaction(); fund.setSender(payer.toSuiAddress());
  fund.transferObjects([fund.splitCoins(fund.gas, [2n * ONE])[0]], key.toSuiAddress());
  await send(fund, payer);
  const request = signInRequest({ approveUrl: 'http://localhost:3000/approve?plan=pro', agent: key.toSuiAddress(), device: 'Kitchen robot' });
  assert.match(qrCode(request.slushUrl, 'text'), /█/);
  const waiting = app.waitForSession(key.toSuiAddress(), { timeoutMs: 90_000, everyMs: 1000 });
  // The phone: the approve page reads which key is asking and shows the same code the device shows.
  const asked = readSignIn(new URL(decodeURIComponent(request.slushUrl.split('/browse/')[1])));
  assert.equal(asked.agent, normalizeSuiAddress(key.toSuiAddress()));
  assert.equal(asked.code, request.code);
  assert.equal(asked.device, 'Kitchen robot');
  const person = await wallet();
  await send(await app.openTx({ owner: person.toSuiAddress(), agent: asked.agent, maxSpend: ONE, perWindow: 2n * ONE, days: 7, fund: 2n * ONE, ifShort: 'fund-part', label: 'Robot', extra: (t) => [t.pure.address(payee)] }), person);
  const t0 = Date.now();
  const signedIn = await waiting;
  assert.ok(signedIn, 'the device never saw the approval');
  assert.equal(signedIn.owner, normalizeSuiAddress(person.toSuiAddress()));
  assert.equal(signedIn.state, 'on');
  await app.act({ signer: key, owner: signedIn.owner, fn: 'charge', amount: ONE / 2n, requestId: 'signin-000001' });
  assert.equal(await balance(payee), ONE / 2n);
  step(`a device signed in by QR: the phone approved, the device saw it in ${Date.now() - t0} ms and charged 0.5 SUI`);

  // Approved before the device started waiting: found at once.
  const again = await app.waitForSession(key.toSuiAddress(), { timeoutMs: 5000 });
  assert.equal(again?.owner, signedIn.owner);
  // Nobody approved: null when the time runs out. Stopped: it throws.
  const { key: lonely } = newSessionKey();
  assert.equal(await app.waitForSession(lonely.toSuiAddress(), { timeoutMs: 2500, everyMs: 1000 }), null);
  const stop = new AbortController(); setTimeout(() => stop.abort(new Error('closed the QR screen')), 300);
  await assert.rejects(app.waitForSession(lonely.toSuiAddress(), { timeoutMs: 60_000, signal: stop.signal }), /closed the QR screen/);
  // A second wallet approves the same key (anyone can name any key): the device refuses to guess whose it is.
  const stranger2 = await wallet();
  await send(await app.openTx({ owner: stranger2.toSuiAddress(), agent: key.toSuiAddress(), maxSpend: ONE, perWindow: ONE, days: 1, fund: ONE, ifShort: 'fund-part', extra: (t) => [t.pure.address(stranger2.toSuiAddress())] }), stranger2);
  // GraphQL trails the chain by a checkpoint or so: wait until it has the second approval.
  const appType = `${normalizeSuiAddress(pkg)}::subscription::Subscription`;
  for (let i = 0; i < 40 && (await openedBy('http://127.0.0.1:9125/graphql', pkg, appType, key.toSuiAddress())).length < 2; i++) await new Promise((r) => setTimeout(r, 250));
  await assert.rejects(app.waitForSession(key.toSuiAddress(), { timeoutMs: 5000 }), /More than one wallet approved this key/);
  // Knowing the owner skips the search.
  assert.equal((await app.waitForSession(key.toSuiAddress(), { owner: person.toSuiAddress(), timeoutMs: 5000 }))?.id, signedIn.id);
  step('approved earlier: found at once; never approved: null; stopped: throws; two wallets: refuses to guess; owner known: no search');
}
console.log('\nall local end-to-end checks passed');
