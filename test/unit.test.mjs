import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session, checkLimits, checkQuote, memoryStore, micro, pickOwner } from '../dist/predict.js';
import { fileStore } from '../dist/node.js';
import { sameType } from '../dist/allowance.js';

const A = '0x' + 'a'.repeat(64), B = '0x' + 'b'.repeat(64), C = '0x' + 'c'.repeat(64);

function quote(over = {}) {
  const now = Date.now();
  const budget = 2_940_000n, fee = 30_000n, reserve = budget / 100n, estimated = 5_600_000n;
  return {
    marketId: A, queueId: B, side: 'up', lowerTick: '500', higherTick: '1073741823',
    budgetMicro: String(budget), orderFeeMicro: String(fee), feeReserveMicro: String(reserve), totalMicro: String(budget + fee + reserve),
    minQuantityMicro: String(estimated * 80n / 100n / 10_000n * 10_000n), payoutIfWinUsdc: Number(estimated) / 1e6, minPayoutIfWinUsdc: Number(estimated * 80n / 100n) / 1e6,
    closesAt: new Date(now + 40_000).toISOString(), strikeUsd: 90_000, quoteModel: 'builder-unsubsidized-v1',
    quotedAt: new Date(now - 500).toISOString(), validUntil: new Date(now + 8000).toISOString(),
    admissionCostMicro: '2900000', estimatedQuantityMicro: String(estimated), ...over,
  };
}

test('dollars are exact', () => {
  assert.equal(micro(3), 3_000_000n);
  assert.equal(micro(1.3), 1_300_000n);
  assert.throws(() => micro(0)); assert.throws(() => micro(-1)); assert.throws(() => micro(1.0000001)); assert.throws(() => micro(NaN));
});

test('limits', () => {
  checkLimits({ perBet: 5, perWeek: 50, days: 30 });
  assert.throws(() => checkLimits({ perBet: 1, perWeek: 50, days: 30 }));
  assert.throws(() => checkLimits({ perBet: 60, perWeek: 50, days: 30 }));
  assert.throws(() => checkLimits({ perBet: 5, perWeek: 50, days: 31 }));
  assert.throws(() => checkLimits({ perBet: 5, perWeek: 50, days: 1.5 }));
});

test('the owner is never guessed', () => {
  assert.equal(pickOwner([{ owner: B, agent: A }, { owner: C, agent: C }], A), B);
  assert.equal(pickOwner([{ owner: B, agent: C }], A), null);
  assert.throws(() => pickOwner([{ owner: B, agent: A }, { owner: C, agent: A }], A), /More than one wallet/);
});

test('a good quote passes; a tampered one is refused', () => {
  const cap = 3_000_000n;
  checkQuote(quote(), 'up', cap);
  const refuse = (over, side = 'up', c = cap) => assert.throws(() => checkQuote(quote(over), side, c), /Refused/);
  refuse({}, 'down');                                                   // other side
  refuse({}, 'up', 2_000_000n);                                         // over the cap
  refuse({ feeReserveMicro: '1' });                                     // fees do not add up
  refuse({ minQuantityMicro: '10000' });                                // payout floor lowered
  refuse({ quotedAt: new Date(Date.now() - 20_000).toISOString() });    // stale
  refuse({ validUntil: new Date(Date.now() + 60_000).toISOString() });  // lives too long
  refuse({ closesAt: new Date(Date.now() + 5000).toISOString() });      // closing
  refuse({ marketId: 'nope' });
  refuse({ lowerTick: '0' });                                           // an up bet priced as a range
  refuse({ totalMicro: '99999999999999999999999' });
  refuse({ quoteModel: 'something-else' });
});

test('keys: create, reload, derive', async () => {
  const { session, secret } = Session.create();
  assert.match(secret, /^suiprivkey/);
  assert.equal(Session.fromSecret(secret).address, session.address);
  const master = crypto.getRandomValues(new Uint8Array(32));
  const u1 = await Session.derive(master, 'tg:1001'), again = await Session.derive(master, 'tg:1001'), u2 = await Session.derive(master, 'tg:1002');
  assert.equal(u1.address, again.address);
  assert.notEqual(u1.address, u2.address);
  await assert.rejects(Session.derive(new Uint8Array(8), 'x'));
});

test('approval link carries the key and the limits, never a secret', () => {
  const { session, secret } = Session.create();
  const link = session.approvalLink({ perBet: 5, perWeek: 50, days: 30 });
  const u = new URL(link);
  assert.equal(u.origin + u.pathname, 'https://yosuku.xyz/agents/predict');
  assert.equal(u.searchParams.get('agent'), session.address);
  assert.equal(u.searchParams.get('bet'), '5'); assert.equal(u.searchParams.get('week'), '50'); assert.equal(u.searchParams.get('days'), '30');
  assert.ok(!link.includes(secret));
  assert.throws(() => session.approvalLink({ perBet: 5, perWeek: 2, days: 30 }));
});

test('a bet with no approval or a bad request is refused before any network call that signs', async () => {
  const { session } = Session.create({ graphqlUrl: 'http://127.0.0.1:9/none' });
  await assert.rejects(session.bet({ side: 'up', usd: 3, requestId: 'short' }), /requestId/);
  await assert.rejects(session.bet({ side: 'sideways', usd: 3, requestId: 'abcdefgh1' }), /Side/);
  const builder = () => Session.create({ builder: { id: A, feePerContract: 20_000_000n } });
  assert.throws(builder, /1%/);
});

test('stores: create is first-writer-wins', async () => {
  for (const s of [memoryStore(), fileStore(mkdtempSync(join(tmpdir(), 'ys-')))]) {
    assert.equal(await s.create('k', { a: 1 }), true);
    assert.equal(await s.create('k', { a: 2 }), false);
    assert.deepEqual(await s.get('k'), { a: 1 });
    await s.put('k', { a: 3 }); assert.deepEqual(await s.get('k'), { a: 3 });
    await s.delete('k'); assert.equal(await s.get('k'), undefined);
  }
});

test('type names compare across padding', () => {
  assert.ok(sameType('0x2::sui::SUI', '0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'));
  assert.ok(!sameType('0x2::sui::SUI', '0x3::sui::SUI'));
});

test('your own app: config is checked and owner controls build offline', async () => {
  const { defineApp, deriveSessionKey, newSessionKey, sessionKeyFromSecret } = await import('../dist/index.js');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64);
  const cfg = { package: P, module: 'subscription', coinType: '0x2::sui::SUI', sessions: { package: P, registry: R } };
  const app = defineApp(cfg);
  assert.throws(() => defineApp({ ...cfg, module: 'Not A Module' }), /module name/);
  assert.throws(() => defineApp({ ...cfg, package: 'nope' }), /not a Sui id/);
  assert.throws(() => defineApp({ package: P, module: 'subscription', coinType: '0x2::sui::SUI', network: 'testnet' }), /no published address/);
  assert.equal(defineApp({ package: P, module: 'subscription', coinType: '0x2::sui::SUI' }).config.package, P);   // mainnet ids are built in
  const s = { id: A, owner: B, agent: C, maxSpend: 10n, expiresMs: Date.now() + 1e6, paused: false, spends: 0, totalSpent: 0n, allowance: { id: P, capId: R }, name: 'n', state: 'on' };
  const calls = (tx) => tx.getData().commands.map((c) => `${c.MoveCall.module}::${c.MoveCall.function}`);
  assert.deepEqual(calls(app.manageTx(s, 'pause')), ['session::pause']);
  assert.deepEqual(calls(app.manageTx(s, 'resume')), ['session::resume']);
  assert.deepEqual(calls(app.manageTx(s, { maxSpend: 5n })), ['session::set_max_spend']);
  assert.deepEqual(calls(app.manageTx(s, 'revoke')), ['session::pause', 'allowance::revoke']);
  const { Transaction } = await import('@mysten/sui/transactions');
  assert.throws(() => app.spendArgs(new Transaction(), s, 11n), /at most/);
  assert.throws(() => app.spendArgs(new Transaction(), { ...s, allowance: null }, 1n), /revoked/);
  assert.equal(app.spendArgs(new Transaction(), s, 10n).length, 3);
  await assert.rejects(app.openTx({ owner: B, agent: B, maxSpend: 1n, perWindow: 2n, days: 1, coinIds: [] }), /different address/);
  await assert.rejects(app.openTx({ owner: B, agent: C, maxSpend: 3n, perWindow: 2n, days: 1, coinIds: [] }), /maxSpend/);
  const open = await app.openTx({ owner: B, agent: C, maxSpend: 1n, perWindow: 2n, days: 30, coinIds: [], extra: (tx) => [tx.pure.address(A)] });
  assert.deepEqual(calls(open), ['allowance::periodic_rate_limit', 'option::some', 'allowance::propose_for_app', 'subscription::open']);
  const act = new Transaction(); app.call(act, s, 'charge', 10n);
  assert.deepEqual(calls(act), ['subscription::charge']);
  assert.throws(() => app.call(new Transaction(), s, 'bad name', 1n), /function name/);
  const { key, secret } = newSessionKey();
  assert.equal(sessionKeyFromSecret(secret).toSuiAddress(), key.toSuiAddress());
  const m = crypto.getRandomValues(new Uint8Array(32));
  assert.equal((await deriveSessionKey(m, 'u1')).toSuiAddress(), (await deriveSessionKey(m, 'u1')).toSuiAddress());
});

test('act needs the owner and a request id; a recorded request id never acts twice', async () => {
  const { defineApp, newSessionKey } = await import('../dist/index.js');
  const { normalizeSuiAddress, toBase64 } = await import('@mysten/sui/utils');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64);
  const store = memoryStore();
  // A stand-in chain: each test line sets what a digest lookup and a send return, and counts the sends.
  let onLookup = () => { throw Object.assign(new Error('Transaction x not found'), { reason: 'notFound' }); };
  let onSend = () => ({ $kind: 'Transaction', Transaction: { digest: 'SENT', effects: { status: { success: true } } } });
  const sent = [];
  const client = {
    getTransaction: async ({ digest }) => onLookup(digest),
    executeTransaction: async (o) => { sent.push(o); return onSend(o); },
    waitForTransaction: async () => ({}),
    simulateTransaction: async () => { throw new Error('reached a fresh build'); },
  };
  const app = defineApp({ package: P, module: 'subscription', coinType: '0x2::sui::SUI', sessions: { package: P, registry: R } }, { client, store });
  const { key } = newSessionKey();
  await assert.rejects(app.act({ signer: key, fn: 'charge', amount: 1n, requestId: 'charge-0001' }), /Pass owner/);
  await assert.rejects(app.act({ signer: key, owner: 'nope', fn: 'charge', amount: 1n, requestId: 'charge-0001' }), /Pass owner/);
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 1n }), /Pass a requestId/);
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 1n, requestId: 'short' }), /Pass a requestId/);
  const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const type = `${normalizeSuiAddress(P)}::subscription::Subscription`;
  const id = 'charge-0001';
  const k = `act/${await sha(`${type}:${normalizeSuiAddress(B)}:${key.toSuiAddress()}:${id}`)}`;
  const print = await sha(JSON.stringify(['charge', '5']));   // the 0.2.0 fingerprint: old records still match
  const order = { signer: key, owner: B, fn: 'charge', amount: 5n, requestId: id };

  // Confirmed: the recorded digest comes back and nothing is sent.
  await store.put(k, { state: 'confirmed', digest: 'D1', print });
  assert.equal(await app.act(order), 'D1');
  await assert.rejects(app.act({ ...order, amount: 6n }), /different action/);
  assert.equal(sent.length, 0);

  // Extra arguments are part of the action: the same id with other extras is refused, the same extras match.
  const { fingerprint } = await import('../dist/app.js');
  const toA = (tx) => [tx.pure.address(A)], toC = (tx) => [tx.pure.address(C)], objA = (tx) => [tx.object(A), tx.pure.u64(9n)];
  assert.equal(await fingerprint('charge', 5n), print);
  assert.equal(await fingerprint('charge', 5n, toA), await fingerprint('charge', 5n, toA));
  const prints = new Set(await Promise.all([undefined, toA, toC, objA].map((x) => fingerprint('charge', 5n, x))));
  assert.equal(prints.size, 4);
  await store.put(k, { state: 'confirmed', digest: 'DA', print: await fingerprint('charge', 5n, toA) });
  assert.equal(await app.act({ ...order, extra: toA }), 'DA');
  await assert.rejects(app.act({ ...order, extra: toC }), /different action/);
  await assert.rejects(app.act(order), /different action/);
  await store.delete(k);
  await assert.rejects(app.act({ ...order, extra: toA }), /fresh build/);   // no record: it goes on to build

  // Cut off, and it landed: the lookup finds it and the record turns confirmed.
  await store.put(k, { state: 'pending', digest: 'D2', print });
  onLookup = () => ({ $kind: 'Transaction', Transaction: { effects: { status: { success: true } } } });
  assert.equal(await app.act(order), 'D2');
  assert.equal((await store.get(k)).state, 'confirmed');
  assert.equal(sent.length, 0);

  // Cut off, and it failed on chain: nothing was spent, so the record goes and a fresh action is built.
  await store.put(k, { state: 'pending', digest: 'D3', print });
  onLookup = () => ({ $kind: 'FailedTransaction', FailedTransaction: { effects: { status: { success: false } } } });
  await assert.rejects(app.act(order), /fresh build/);
  assert.equal(await store.get(k), undefined);

  // Cut off before it reached Sui: the same signed bytes go again, and nothing new is signed.
  const bytes = toBase64(new Uint8Array([7, 7, 7]));
  onLookup = () => { throw Object.assign(new Error('Transaction D4 not found'), { reason: 'notFound' }); };
  await store.put(k, { state: 'pending', digest: 'D4', print, bytes, signature: 'SIG' });
  assert.equal(await app.act(order), 'SENT');
  assert.equal(sent.length, 1);
  assert.equal(toBase64(sent[0].transaction), bytes);
  assert.deepEqual(sent[0].signatures, ['SIG']);
  assert.equal((await store.get(k)).state, 'confirmed');

  // Its inputs moved on, so Sui will not take it again: the record stays and the error says what to check.
  await store.put(k, { state: 'pending', digest: 'D5', print, bytes, signature: 'SIG' });
  onSend = () => { throw new Error('Object version unavailable for consumption'); };
  await assert.rejects(app.act(order), /D5\) is not on chain, and Sui would not take its signed copy again/);
  assert.equal((await store.get(k)).state, 'pending');

  // A 0.2.0 record has no signed copy: it says so rather than guessing.
  await store.put(k, { state: 'pending', digest: 'D6', print });
  await assert.rejects(app.act(order), /pending \(D6\) and not on chain, and its record holds no signed copy/);

  // Found without a result: never read as a failure.
  onLookup = () => ({ $kind: 'Transaction', Transaction: {} });
  await assert.rejects(app.act(order), /found this request \(D6\) but not its result/);
  assert.equal((await store.get(k)).state, 'pending');

  // Signed to run until epoch 10. Still epoch 10: the same bytes go again.
  let epoch = '10';
  client.getCurrentSystemState = async () => ({ systemState: { epoch } });
  onLookup = () => { throw Object.assign(new Error('Transaction D7 not found'), { reason: 'notFound' }); };
  onSend = () => ({ $kind: 'Transaction', Transaction: { digest: 'D7', effects: { status: { success: true } } } });
  await store.put(k, { state: 'pending', digest: 'D7', print, bytes, signature: 'SIG', expires: '10' });
  assert.equal(await app.act(order), 'D7');
  // Epoch 12: it can never run. The id is closed with that answer, and a later retry gets it without asking the chain.
  const sentBefore = sent.length;
  epoch = '12';
  await store.put(k, { state: 'pending', digest: 'D8', print, bytes, signature: 'SIG', expires: '10' });
  await assert.rejects(app.act(order), /D8\) never reached Sui, and it was signed to run only until epoch 10\. It can no longer run/);
  assert.deepEqual(await store.get(k), { state: 'expired', digest: 'D8', print, expires: '10' });
  onLookup = () => { throw new Error('should not be asked'); };
  await assert.rejects(app.act(order), /can no longer run/);
  assert.equal(sent.length, sentBefore);
  await store.delete(k);

  // 0.4.1: it ran in the last moment of its final epoch, between the epoch read and the lookup. The first chain call
  // sees epoch 10 and nothing landed; every call after sees epoch 11 and the request landed. The epoch is read first,
  // so it comes back confirmed (0.4.0 looked first and would have closed it as "never reached Sui" though it spent).
  let calls = 0;
  const later = () => calls++ > 0;
  client.getCurrentSystemState = async () => ({ systemState: { epoch: later() ? '11' : '10' } });
  onLookup = () => { if (later()) return { $kind: 'Transaction', Transaction: { effects: { status: { success: true } } } }; throw Object.assign(new Error('Transaction D9 not found'), { reason: 'notFound' }); };
  await store.put(k, { state: 'pending', digest: 'D9', print, bytes, signature: 'SIG', expires: '10' });
  assert.equal(await app.act(order), 'D9');
  assert.equal((await store.get(k)).state, 'confirmed');
  assert.equal(sent.length, sentBefore);
  await store.delete(k);

  // extra must build the same arguments every time: one that counts, or reads a millisecond clock, is caught before
  // anything is sent.
  let n = 0;
  await assert.rejects(app.act({ ...order, requestId: 'charge-0009', extra: (tx) => [tx.pure.u64(n++)] }), /different arguments on a second call/);
  await assert.rejects(app.act({ ...order, requestId: 'charge-0010', extra: (tx) => [tx.pure.u64(BigInt(Date.now()))] }), /different arguments on a second call/);

  // The node is down: unknown is not missing, so nothing is sent.
  onLookup = () => { throw Object.assign(new Error('Transaction D6 not found'), { reason: 'notFound' }); };
  await store.put(k, { state: 'pending', digest: 'D6', print, bytes, signature: 'SIG', expires: '10' });
  client.getCurrentSystemState = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(app.act(order), /Could not read the current epoch/);
  client.getCurrentSystemState = async () => ({ systemState: { epoch: '10' } });
  onLookup = () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(app.act(order), /Could not ask Sui/);
  assert.equal(sent.length, sentBefore);
});

test('openTx checks its numbers and moves only what the session can spend', async () => {
  const { defineApp } = await import('../dist/index.js');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64);
  const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
  const wallet = (addressBalance, coinBalance, coins = []) => ({
    getBalance: async () => ({ balance: { addressBalance: String(addressBalance), coinBalance: String(coinBalance), balance: String(addressBalance + coinBalance) } }),
    listCoins: async () => ({ objects: coins.map(([objectId, balance]) => ({ objectId, balance: String(balance) })), hasNextPage: false, cursor: null }),
  });
  const kinds = (tx) => tx.getData().commands.map((c) => c.$kind === 'MoveCall' ? `${c.MoveCall.module}::${c.MoveCall.function}` : c.$kind);
  const make = (coinType, client) => defineApp({ package: P, module: 'subscription', coinType, sessions: { package: P, registry: R } }, { client });
  const base = { owner: B, agent: C, maxSpend: 1000n, perWindow: 2000n, days: 7 };   // one window, so the lifetime cap is 2000

  const app = make(USDC, wallet(0, 0));
  await assert.rejects(app.openTx({ ...base, days: 4000, coinIds: [] }), /at most 3650/);
  await assert.rejects(app.openTx({ ...base, windowMs: 0, coinIds: [] }), /windowMs/);
  await assert.rejects(app.openTx({ ...base, lifetimeCap: 10n, coinIds: [] }), /lifetimeCap/);

  // 1000 already in the address balance, so 1000 more, split from the largest coin; the small coin is untouched.
  const usdc = await make(USDC, wallet(1000, 5300, [[A, 300], [B, 5000]])).openTx(base);
  const d = usdc.getData();
  assert.deepEqual(kinds(usdc).slice(0, 2), ['SplitCoins', 'coin::send_funds']);
  const objects = d.inputs.map((i) => i.UnresolvedObject?.objectId).filter(Boolean);
  assert.ok(objects.includes(B) && !objects.includes(A));
  // Enough already there: nothing moves.
  assert.deepEqual(kinds(await make(USDC, wallet(5000, 9000, [[A, 9000]])).openTx(base)).slice(0, 1), ['allowance::periodic_rate_limit']);
  // SUI: taken from the gas coin.
  const sui = await make('0x2::sui::SUI', wallet(0, 10_000_000_000)).openTx(base);
  assert.deepEqual(kinds(sui).slice(0, 2), ['SplitCoins', 'coin::send_funds']);
  assert.equal(sui.getData().commands[0].SplitCoins.coin.$kind, 'GasCoin');
  // Short: it refuses by default, and says the numbers. SUI keeps 0.1 SUI for gas.
  await assert.rejects(make('0x2::sui::SUI', wallet(0, 50_000_000)).openTx(base), /needs 2000 in the address balance, but the wallet can put in 0, keeping 0.1 SUI for gas/);
  await assert.rejects(make(USDC, wallet(200, 300, [[A, 300]])).openTx(base), /needs 2000 in the address balance, but the wallet can put in 500/);
  await assert.rejects(make(USDC, wallet(0, 0)).openTx({ ...base, ifShort: 'maybe' }), /ifShort/);
  // `cap` is 0.3.0's name for lifetimeCap, kept so code written for 0.3.0 still reads it.
  assert.deepEqual(await make(USDC, wallet(200, 300, [[A, 300]])).funding(base), { target: 2000n, lifetimeCap: 2000n, inAddressBalance: 200n, moving: 300n, short: 1500n, cap: 2000n });
  assert.deepEqual(await make(USDC, wallet(5000, 0)).funding(base), { target: 2000n, lifetimeCap: 2000n, inAddressBalance: 5000n, moving: 0n, short: 0n, cap: 2000n });
  assert.deepEqual(await make('0x2::sui::SUI', wallet(0, 600_000_000)).funding({ ...base, perWindow: 1_000_000_000n }), { target: 1_000_000_000n, lifetimeCap: 1_000_000_000n, inAddressBalance: 0n, moving: 500_000_000n, short: 500_000_000n, cap: 1_000_000_000n });
  // A year of $10 a month asks for one month up front, not the year: the window is what it needs to start.
  const month = { ...base, maxSpend: 10n, perWindow: 10n, windowMs: 30 * 86_400_000, days: 360 };
  const rich = make(USDC, wallet(0, 500, [[A, 500]]));
  assert.deepEqual(await rich.funding(month), { target: 10n, lifetimeCap: 120n, inAddressBalance: 0n, moving: 10n, short: 0n, cap: 120n });
  assert.deepEqual(await rich.funding({ ...month, fund: 'lifetime' }), { target: 120n, lifetimeCap: 120n, inAddressBalance: 0n, moving: 120n, short: 0n, cap: 120n });
  assert.deepEqual(await rich.funding({ ...month, fund: 30n }), { target: 30n, lifetimeCap: 120n, inAddressBalance: 0n, moving: 30n, short: 0n, cap: 120n });
  await assert.rejects(rich.funding({ ...month, fund: 0n }), /fund is/);
  await assert.rejects(rich.funding({ ...month, fund: 121n }), /fund is/);
  await assert.rejects(rich.funding({ ...month, fund: 'all' }), /fund is/);
  await assert.rejects(make(USDC, wallet(0, 50, [[A, 50]])).openTx({ ...month, fund: 'lifetime' }), /needs 120/);
  assert.equal(kinds(await make(USDC, wallet(0, 50, [[A, 50]])).openTx(month))[0], 'SplitCoins');
  // Topping up for later windows: only what is missing, from the owner's coins.
  const top = await make(USDC, wallet(4, 500, [[A, 500]])).topUpTx({ owner: B, upTo: 10n });
  assert.deepEqual(kinds(top), ['SplitCoins', 'coin::send_funds']);
  assert.equal(top.getData().sender, B);
  await assert.rejects(make(USDC, wallet(10, 500, [[A, 500]])).topUpTx({ owner: B, upTo: 10n }), /already holds 10/);
  await assert.rejects(make(USDC, wallet(0, 0)).topUpTx({ owner: B, upTo: 10n }), /none of this coin/);
  await assert.rejects(make(USDC, wallet(0, 5, [[A, 5]])).topUpTx({ owner: B, upTo: 10n }), /needs 10/);
  assert.deepEqual(kinds(await make(USDC, wallet(0, 5, [[A, 5]])).topUpTx({ owner: B, upTo: 10n, ifShort: 'fund-part' })), ['coin::send_funds']);
  await assert.rejects(make(USDC, wallet(0, 0)).topUpTx({ owner: B, upTo: 0n }), /upTo/);
  // Asked for: it opens with what is there. Whole coins go in without a split.
  const part = await make(USDC, wallet(200, 300, [[A, 300]])).openTx({ ...base, ifShort: 'fund-part' });
  assert.deepEqual(kinds(part).slice(0, 2), ['coin::send_funds', 'allowance::periodic_rate_limit']);
  assert.deepEqual(kinds(await make('0x2::sui::SUI', wallet(0, 50_000_000)).openTx({ ...base, ifShort: 'fund-part' })).slice(0, 1), ['allowance::periodic_rate_limit']);
  // Chosen coins (coinIds) skip the check: the app decided.
  assert.equal(kinds(await make(USDC, wallet(0, 0)).openTx({ ...base, coinIds: [] }))[0], 'allowance::periodic_rate_limit');
});

test('a bet cut off after sending is finished from the chain', async () => {
  const { bcs } = await import('@mysten/sui/bcs');
  const { SESSION_TYPE_PACKAGE } = await import('../dist/constants.js');
  const store = memoryStore();
  let onLookup = () => { throw Object.assign(new Error('Transaction x not found'), { reason: 'notFound' }); };
  // Sui's clock (the shared 0x6 object): 0.4.1 decides "the round has closed" by it, not by this machine's clock.
  let chainNow = () => Date.now();
  const client = {
    getTransaction: async ({ digest }) => onLookup(digest),
    getObject: async ({ objectId }) => { assert.equal(objectId, '0x6'); return { object: { json: { timestamp_ms: String(chainNow()) } } }; },
  };
  const { session } = Session.create({ client, store });
  session.setOwner(B);
  const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const id = 'bet-00000001';
  const k = `bet/${await sha(`${B}:${session.address}:${id}`)}`;
  const print = await sha(JSON.stringify(['up', '3000000', '1m']));
  const closesAt = new Date(Date.now() + 60_000).toISOString();
  const terms = { side: 'up', marketId: A, queueId: C, strikeUsd: 90_000, closesAt, payoutIfWinUsdc: 5.6, minPayoutIfWinUsdc: 4.48, sessionId: B };
  const queued = bcs.struct('BetQueued', { plan: bcs.Address, owner: bcs.Address, wrapper: bcs.Address, market: bcs.Address, record: bcs.u64(), total_debit: bcs.u64(), budget: bcs.u64(), order_fee: bcs.u64(), application_fee: bcs.u64(), min_quantity: bcs.u64() })
    .serialize({ plan: B, owner: B, wrapper: A, market: A, record: 42n, total_debit: 2_999_400n, budget: 2_940_000n, order_fee: 30_000n, application_fee: 0n, min_quantity: 0n }).toBytes();
  const bet = { side: 'up', usd: 3, requestId: id };

  // Not there yet: refused, nothing guessed.
  await store.put(k, { state: 'pending', digest: 'B1', print, terms });
  await assert.rejects(session.bet(bet), /pending or uncertain \(B1\) and is not on chain yet/);
  // It landed: the receipt is rebuilt from its event and the bet joins the list sweep() settles.
  onLookup = () => ({ $kind: 'Transaction', Transaction: { effects: { status: { success: true } }, events: [{ eventType: `${SESSION_TYPE_PACKAGE}::prediction_agent::BetQueued`, bcs: queued }] } });
  const r = await session.bet(bet);
  assert.equal(r.digest, 'B1'); assert.equal(r.record, '42'); assert.equal(r.totalUsd, 2.9994); assert.equal(r.state, 'queued');
  assert.deepEqual((await store.get(k)).receipt, r);
  assert.equal((await store.get(`pending/${session.address}`)).length, 1);
  // Failed on chain: the record goes (a fresh bet would be priced next).
  await store.put(k, { state: 'pending', digest: 'B2', print, terms });
  onLookup = () => ({ $kind: 'FailedTransaction', FailedTransaction: { effects: { status: { success: false } } } });
  await assert.rejects(session.bet(bet));
  assert.equal(await store.get(k), undefined);
  // Never reached Sui and its round has closed: it can never be placed. The id is closed, so a late retry never bets
  // on a later round.
  onLookup = () => { throw Object.assign(new Error('Transaction B4 not found'), { reason: 'notFound' }); };
  const past = { ...terms, closesAt: new Date(Date.now() - 120_000).toISOString() };
  await store.put(k, { state: 'pending', digest: 'B4', print, terms: past });
  await assert.rejects(session.bet(bet), /B4\) never reached Sui, and its round closed at .* UTC, so it can no longer be placed/);
  assert.equal((await store.get(k)).state, 'closed');
  onLookup = () => { throw new Error('should not be asked'); };
  await assert.rejects(session.bet(bet), /can no longer be placed/);
  // This machine's clock runs fast: by it the round closed two minutes ago, but Sui says only 30 s. Not closed yet.
  onLookup = () => { throw Object.assign(new Error('Transaction B5 not found'), { reason: 'notFound' }); };
  const fastClosesAt = Date.now() - 120_000;
  chainNow = () => fastClosesAt + 30_000;
  await store.put(k, { state: 'pending', digest: 'B5', print, terms: { ...terms, closesAt: new Date(fastClosesAt).toISOString() } });
  await assert.rejects(session.bet(bet), /pending or uncertain \(B5\) and is not on chain yet/);
  assert.equal((await store.get(k)).state, 'pending');
  // It lands between the clock read and the lookup (the first call sees 30 s past the close and nothing landed; later
  // calls see 90 s and the bet landed): the clock is read first, so its receipt comes back, not "can no longer be placed".
  let calls = 0;
  const later = () => calls++ > 0;
  chainNow = () => fastClosesAt + (later() ? 90_000 : 30_000);
  onLookup = () => { if (later()) return { $kind: 'Transaction', Transaction: { effects: { status: { success: true } }, events: [{ eventType: `${SESSION_TYPE_PACKAGE}::prediction_agent::BetQueued`, bcs: queued }] } }; throw Object.assign(new Error('Transaction B5 not found'), { reason: 'notFound' }); };
  assert.equal((await session.bet(bet)).digest, 'B5');
  // Sui's clock cannot be read: unknown is not "closed".
  await store.put(k, { state: 'pending', digest: 'B6', print, terms: past });
  client.getObject = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(session.bet(bet), /Could not read the time from Sui/);
  assert.equal((await store.get(k)).state, 'pending');
  chainNow = () => Date.now(); client.getObject = async () => ({ object: { json: { timestamp_ms: String(chainNow()) } } });
  // A record written before 0.3.0 (no terms) is never guessed at.
  await store.put(k, { state: 'pending', digest: 'B3', print });
  await assert.rejects(session.bet(bet), /pending or uncertain \(B3\)/);
});

test('the gas station dry run carries no signature', async () => {
  const { createServer } = await import('node:http');
  const { sponsorDryRun, endpoints } = await import('../dist/predict.js');
  let got = null;
  const server = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got = JSON.parse(b); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ dryRun: true })); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const signer = { toSuiAddress: () => A, signTransaction: async () => { throw new Error('signed'); } };
    assert.equal(await sponsorDryRun(endpoints({ gasUrl: `http://127.0.0.1:${server.address().port}` }), new Uint8Array([1, 2, 3]), signer), null);
    assert.equal(got.sender, A);
    assert.ok(Buffer.from(got.txSignature, 'base64').every((x) => x === 0));
  } finally { server.close(); }
});

test('a damaged file record says so instead of failing later', async () => {
  const { writeFileSync, readdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'ys-'));
  const s = fileStore(dir);
  await s.put('k', { a: 1 });
  const [file] = readdirSync(dir).filter((f) => f.endsWith('.json'));
  writeFileSync(join(dir, file), '{"a":');
  await assert.rejects(s.get('k'), /damaged/);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);
});
