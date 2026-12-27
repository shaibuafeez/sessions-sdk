import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session, checkLimits, checkQuote, memoryStore, micro, pickOwner } from '../dist/predict.js';
import { fileStore } from '../dist/node.js';
import { sameType } from '../dist/allowance.js';

const A = '0x' + 'a'.repeat(64), B = '0x' + 'b'.repeat(64), C = '0x' + 'c'.repeat(64);

// A stand-in for client.ledgerService: each call returns { response } like the gRPC client does. A "not found" carries
// the node's stamps the way Sui's replies do.
function ledger({ tx = () => ({}), info = () => ({ epoch: 10n, checkpointHeight: 500n, chainId: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S' }), epoch = () => null } = {}) {
  const call = (f) => ({ response: (async () => f())() });
  return {
    getTransaction: (req) => call(() => tx(req.digest)),
    getServiceInfo: () => call(info),
    getEpoch: (req) => call(() => ({ epoch: epoch(req.epoch) })),
  };
}
const notFound = (n) => Object.assign(new Error('Transaction not found'), { code: 'NOT_FOUND', meta: { 'x-sui-epoch': String(n.epoch), 'x-sui-timestamp-ms': String(n.ms), 'x-sui-lowest-available-checkpoint': String(n.lowest) } });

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
  // After an upgrade, the library's own calls go to its newest version; its types keep the first version's address.
  const N = '0x' + '3'.repeat(64);
  const up = defineApp({ ...cfg, sessions: { package: P, registry: R, publishedAt: N } });
  assert.equal(up.manageTx(s, 'pause').getData().commands[0].MoveCall.package, N);
  assert.equal(app.manageTx(s, 'pause').getData().commands[0].MoveCall.package, P);
  assert.throws(() => defineApp({ ...cfg, sessions: { package: P, registry: R, publishedAt: 'nope' } }), /sessions.publishedAt is not a Sui id/);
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
    // A node that has nothing, at epoch 10, keeping everything since checkpoint 0.
    ledgerService: ledger({ tx: () => { throw notFound({ epoch: 10n, ms: Date.now(), lowest: 0n }); } }),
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

  // Cut off, and it failed on chain: nothing was spent, so it is marked failed and a fresh action is built. The next
  // attempt has a record of its own, and once that one is confirmed the retry finds it.
  await store.put(k, { state: 'pending', digest: 'D3', print });
  onLookup = () => ({ $kind: 'FailedTransaction', FailedTransaction: { effects: { status: { success: false } } } });
  await assert.rejects(app.act(order), /fresh build/);
  assert.deepEqual(await store.get(k), { state: 'failed', digest: 'D3', print });
  await store.put(`${k}/1`, { state: 'pending', digest: 'D3b', print });
  onLookup = (d) => { assert.equal(d, 'D3b'); return { $kind: 'Transaction', Transaction: { effects: { status: { success: true } } } }; };
  assert.equal(await app.act(order), 'D3b');
  assert.deepEqual(await store.get(k), { state: 'confirmed', digest: 'D3b', print });
  await assert.rejects(app.act({ ...order, amount: 6n }), /different action/);
  await store.delete(`${k}/1`);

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

  // From here a second node answers too (client.ledgerService): the one that says "not found" stamps its reply with
  // its own epoch, time and oldest kept checkpoint, and only that reply decides whether a request can still run.
  let node = { epoch: 10n, ms: Date.now(), lowest: 400n, has: false };
  client.ledgerService = ledger({ tx: () => { if (node.has) return {}; throw notFound(node); }, epoch: (e) => ({ firstCheckpoint: 450n + e, start: { seconds: 0n, nanos: 0 } }) });
  onLookup = () => { throw Object.assign(new Error('Transaction D7 not found'), { reason: 'notFound' }); };
  onSend = () => ({ $kind: 'Transaction', Transaction: { digest: 'D7', effects: { status: { success: true } } } });

  // Signed (at checkpoint 500) to run until epoch 10. Still epoch 10: the same bytes go again.
  await store.put(k, { state: 'pending', digest: 'D7', print, bytes, signature: 'SIG', expires: '10', from: '500' });
  assert.equal(await app.act(order), 'D7');
  const sentBefore = sent.length;

  // Epoch 11: it can no longer run, but a node that was catching up could have crossed into epoch 11 during the
  // lookup itself. Not closed and not sent; it says when it will be certain.
  node = { ...node, epoch: 11n };
  await store.put(k, { state: 'pending', digest: 'D8', print, bytes, signature: 'SIG', expires: '10', from: '500' });
  await assert.rejects(app.act(order), /D8\) is not on chain and was signed to run only until epoch 10, so it can no longer run\. It is closed for good from epoch 12/);
  assert.equal((await store.get(k)).state, 'pending');

  // Epoch 12, and that node keeps every checkpoint since it was signed: it can never run. The id is closed with that
  // answer, and a later retry gets it without asking the chain.
  node = { ...node, epoch: 12n };
  await assert.rejects(app.act(order), /D8\) never reached Sui, and it was signed to run only until epoch 10\. It can no longer run/);
  assert.deepEqual(await store.get(k), { state: 'expired', digest: 'D8', print, expires: '10' });
  onLookup = () => { throw new Error('should not be asked'); };
  await assert.rejects(app.act(order), /can no longer run/);
  onLookup = () => { throw Object.assign(new Error('Transaction D8 not found'), { reason: 'notFound' }); };

  // The node no longer keeps the checkpoint it was signed at: "not found" there proves nothing.
  node = { ...node, lowest: 501n };
  await store.put(k, { state: 'pending', digest: 'D8', print, bytes, signature: 'SIG', expires: '10', from: '500' });
  await assert.rejects(app.act(order), /no longer keeps transactions from when it was signed \(checkpoint 500; it keeps 501 on\)/);
  assert.equal((await store.get(k)).state, 'pending');
  // A 0.4.1 record has no checkpoint: the first checkpoint of the epoch it was signed in (9) stands in for it.
  node = { ...node, lowest: 460n };
  await store.put(k, { state: 'pending', digest: 'D8', print, bytes, signature: 'SIG', expires: '10' });
  await assert.rejects(app.act(order), /checkpoint 459; it keeps 460 on/);
  node = { ...node, lowest: 459n };
  await assert.rejects(app.act(order), /D8\) never reached Sui/);
  await store.delete(k);

  // The case 0.4.1 left open: the node behind the load balancer that answered the lookup had not read as far as the
  // one that read the epoch. Now nothing is closed unless the node saying "not found" is itself past the margin, and
  // a node that has the request while another does not stops everything.
  node = { ...node, has: true };
  await store.put(k, { state: 'pending', digest: 'D9', print, bytes, signature: 'SIG', expires: '10', from: '500' });
  await assert.rejects(app.act(order), /One Sui node has this request \(D9\) and another does not yet/);
  assert.equal((await store.get(k)).state, 'pending');
  node = { ...node, has: false };
  await store.delete(k);

  // extra must build the same arguments every time: one that counts, or reads a millisecond clock, is caught before
  // anything is sent.
  let n = 0;
  await assert.rejects(app.act({ ...order, requestId: 'charge-0009', extra: (tx) => [tx.pure.u64(n++)] }), /different arguments on a second call/);
  await assert.rejects(app.act({ ...order, requestId: 'charge-0010', extra: (tx) => [tx.pure.u64(BigInt(Date.now()))] }), /different arguments on a second call/);

  // The node is down, or answers without its stamps: unknown is not missing, so nothing is sent.
  await store.put(k, { state: 'pending', digest: 'D6', print, bytes, signature: 'SIG', expires: '10', from: '500' });
  client.ledgerService = ledger({ tx: () => { throw Object.assign(new Error('unavailable'), { code: 'UNAVAILABLE' }); } });
  await assert.rejects(app.act(order), /Could not ask Sui about this request \(D6\)/);
  client.ledgerService = ledger({ tx: () => { throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', meta: {} }); } });
  await assert.rejects(app.act(order), /Could not ask Sui about this request \(D6\)/);
  onLookup = () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(app.act(order), /Could not ask Sui/);
  assert.equal(sent.length, sentBefore);
});

test('a request recorded with @mysten/sui 2 is still the same request with 3', async () => {
  // Made by 0.7.0 with @mysten/sui 2.39.1. If one changes, a retry of a recorded request is refused as a different action.
  const { fingerprint } = await import('../dist/app.js');
  const D = '11111111111111111111111111111111';
  const made = [
    [undefined, '662434bc6d42c6d85acea7e6e129c22e89d76c0cc31b88c47e649d9e34a20a72'],
    [(tx) => [tx.pure.address(A)], '5da4fd3e666f1bda49bc94e079be50427814b303a1e3f7d28ce544958407bea1'],
    [(tx) => [tx.object(A), tx.pure.u64(9n)], '5852af4319b1be7a0b71df70d5e8254ade9fea6cb76a4c2f89a859fc1320405e'],
    [(tx) => [tx.pure.string('plan'), tx.pure.vector('u8', [1, 2, 3]), tx.pure.option('u64', 5n), tx.pure.option('u64', null), tx.pure.bool(true), tx.object.clock(), tx.object.random()], 'a86852d107d22c3055c967d04e62e88d23ac22cf1e00ede7509b509b4bc3c44b'],
    [(tx) => [tx.sharedObjectRef({ objectId: A, initialSharedVersion: 3, mutable: true }), tx.objectRef({ objectId: C, version: '7', digest: D })], '413462d2f581f173182403a4de10ddb66642057105e748c0560c18f71f416f71'],
    [(tx) => [tx.moveCall({ target: `${C}::price::read`, typeArguments: ['0x2::sui::SUI'], arguments: [tx.object(A)] })], '3d72913ffd3118dc156580e6ef1f1b569f9f413b7e9a05415a6991f51bf915b4'],
    [(tx) => [tx.withdrawal({ amount: 5n, type: '0x2::sui::SUI' })], '1208e1acb5536c4febda833dca71a4b570e276d6b7950d93a80336cd6529d40b'],
  ];
  for (const [extra, print] of made) assert.equal(await fingerprint('charge', 5n, extra), print);
});

test('openTx checks its numbers and moves only what the session can spend', async () => {
  const { defineApp } = await import('../dist/index.js');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64);
  const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
  const DIGEST = '11111111111111111111111111111111';
  const wallet = (addressBalance, coinBalance, coins = coinBalance ? [[D, coinBalance]] : []) => ({
    getBalance: async () => ({ balance: { addressBalance: String(addressBalance), coinBalance: String(coinBalance), balance: String(addressBalance + coinBalance) } }),
    listCoins: async () => ({ objects: coins.map(([objectId, balance]) => ({ objectId, balance: String(balance), version: '7', digest: DIGEST })), hasNextPage: false, cursor: null }),
  });
  const D = '0x' + 'd'.repeat(64), E = '0x' + 'e'.repeat(64);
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
  // SUI: split from the gas, and the gas is paid with coins named here, the fewest that cover it and 0.1 SUI. Never
  // left to the Sui SDK: once the address balance holds SUI, it pays gas partly from there and every coin ends up in it.
  const sui = await make('0x2::sui::SUI', wallet(5, 10_000_000_000)).openTx(base);
  assert.deepEqual(kinds(sui).slice(0, 2), ['SplitCoins', 'coin::send_funds']);
  assert.equal(sui.getData().commands[0].SplitCoins.coin.$kind, 'GasCoin');
  assert.deepEqual(sui.getData().gasData.payment, [{ objectId: D, version: '7', digest: DIGEST }]);
  const two = await make('0x2::sui::SUI', wallet(0, 0, [[A, 60_000_000], [E, 5], [D, 90_000_000]])).openTx({ ...base, maxSpend: 50_000_000n, perWindow: 50_000_000n });
  assert.deepEqual(two.getData().gasData.payment.map((p) => p.objectId), [D, A]);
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
  // The node that says "not found" stamps its reply with its own time: that decides whether the round has closed.
  let node = { epoch: 20n, ms: Date.now(), lowest: 400n, has: false };
  const client = {
    getTransaction: async ({ digest }) => onLookup(digest),
    ledgerService: ledger({ tx: () => { if (node.has) return {}; throw notFound(node); }, epoch: (e) => ({ firstCheckpoint: 100n * e, start: { seconds: (BigInt(Date.now()) - (20n - e) * 86_400_000n) / 1000n, nanos: 0 } }) }),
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
  await store.put(k, { state: 'pending', digest: 'B1', print, terms, from: '500' });
  await assert.rejects(session.bet(bet), /pending or uncertain \(B1\) and is not on chain yet/);
  // It landed: the receipt is rebuilt from its event and the bet joins the list sweep() settles.
  onLookup = () => ({ $kind: 'Transaction', Transaction: { effects: { status: { success: true } }, events: [{ eventType: `${SESSION_TYPE_PACKAGE}::prediction_agent::BetQueued`, bcs: queued }] } });
  const r = await session.bet(bet);
  assert.equal(r.digest, 'B1'); assert.equal(r.record, '42'); assert.equal(r.totalUsd, 2.9994); assert.equal(r.state, 'queued');
  assert.deepEqual((await store.get(k)).receipt, r);
  assert.equal((await store.get(`pending/${session.address}`)).length, 1);
  // Failed on chain: marked so (a fresh bet would be priced next).
  await store.put(k, { state: 'pending', digest: 'B2', print, terms, from: '500' });
  onLookup = () => ({ $kind: 'FailedTransaction', FailedTransaction: { effects: { status: { success: false } } } });
  await assert.rejects(session.bet(bet));
  assert.deepEqual(await store.get(k), { state: 'failed', digest: 'B2', print });

  // Never reached Sui and its round closed two minutes ago: it can no longer be placed, but a node catching up could
  // have read past the close during the lookup itself. Not closed yet; it says when it will be certain.
  onLookup = () => { throw Object.assign(new Error('Transaction B4 not found'), { reason: 'notFound' }); };
  const closedAt = Date.now() - 120_000;
  const past = { ...terms, closesAt: new Date(closedAt).toISOString() };
  await store.put(k, { state: 'pending', digest: 'B4', print, terms: past, from: '500' });
  await assert.rejects(session.bet(bet), /B4\) is not on chain and its round closed at .* UTC, so it can no longer be placed\. It is closed for good a day after the close/);
  assert.equal((await store.get(k)).state, 'pending');
  // A day after the close by that node's own stamp, and it keeps every checkpoint since the bet was signed: closed for
  // good, so a late retry never bets on a later round.
  node = { ...node, ms: closedAt + 60_000 + 86_400_000 + 1 };
  await assert.rejects(session.bet(bet), /B4\) never reached Sui, and its round closed at .* UTC, so it can no longer be placed/);
  assert.equal((await store.get(k)).state, 'closed');
  onLookup = () => { throw new Error('should not be asked'); };
  await assert.rejects(session.bet(bet), /can no longer be placed/);
  onLookup = () => { throw Object.assign(new Error('Transaction B5 not found'), { reason: 'notFound' }); };
  // The node no longer keeps the checkpoint it was signed at: nothing is closed.
  node = { ...node, lowest: 501n };
  await store.put(k, { state: 'pending', digest: 'B5', print, terms: past, from: '500' });
  await assert.rejects(session.bet(bet), /no longer keeps transactions from when it was signed \(checkpoint 500; it keeps 501 on\)/);
  assert.equal((await store.get(k)).state, 'pending');
  // A 0.4.1 record has no checkpoint: the first checkpoint of the epoch that began by eight days before the close
  // stands in (epoch 11 here, checkpoint 1100), since a bet is signed at most a week and its wait before the close.
  await store.put(k, { state: 'pending', digest: 'B5', print, terms: past });
  node = { ...node, lowest: 1101n };
  await assert.rejects(session.bet(bet), /checkpoint 1100; it keeps 1101 on/);
  node = { ...node, lowest: 1100n };
  await assert.rejects(session.bet(bet), /B5\) never reached Sui/);
  // This machine's clock runs fast: by it the round closed two minutes ago, but the node says only 30 s. Not closed.
  const fastClosesAt = Date.now() - 120_000;
  node = { ...node, ms: fastClosesAt + 30_000 };
  await store.put(k, { state: 'pending', digest: 'B6', print, terms: { ...terms, closesAt: new Date(fastClosesAt).toISOString() }, from: '500' });
  await assert.rejects(session.bet(bet), /pending or uncertain \(B6\) and is not on chain yet/);
  assert.equal((await store.get(k)).state, 'pending');
  // One node has it and the one asked about the time does not: nothing is decided.
  node = { ...node, has: true, ms: Date.now() + 2 * 86_400_000 };
  await store.put(k, { state: 'pending', digest: 'B7', print, terms: past, from: '500' });
  await assert.rejects(session.bet(bet), /One Sui node has this request \(B7\)/);
  node = { ...node, has: false };
  // The node cannot be asked: unknown is not "closed".
  client.ledgerService = ledger({ tx: () => { throw Object.assign(new Error('unavailable'), { code: 'UNAVAILABLE' }); } });
  await assert.rejects(session.bet(bet), /Could not ask Sui about this request \(B7\)/);
  assert.equal((await store.get(k)).state, 'pending');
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

test('found in review 6: the network picks its endpoints, inputs are checked, a typo never just pauses', async () => {
  const { defineApp, endpoints, newSessionKey } = await import('../dist/index.js');
  const { why } = await import('../dist/app.js');
  const { manageTx: betManage } = await import('../dist/predict.js');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64);
  const config = { package: P, module: 'subscription', coinType: '0x2::sui::SUI', sessions: { package: P, registry: R } };

  // network: 'testnet' or 'localnet' used to reach mainnet unless a URL was passed.
  assert.equal(endpoints().graphqlUrl, 'https://graphql.mainnet.sui.io/graphql');
  assert.equal(endpoints({}, 'testnet').graphqlUrl, 'https://graphql.testnet.sui.io/graphql');
  assert.equal(endpoints({}, 'localnet').graphqlUrl, 'http://127.0.0.1:9125/graphql');
  assert.equal(endpoints({ graphqlUrl: 'http://x/graphql' }, 'testnet').graphqlUrl, 'http://x/graphql');
  assert.throws(() => endpoints({}, 'devnet'), /network is/);
  assert.equal(defineApp({ ...config, network: 'testnet' }).net.network, 'testnet');

  // appType is a Move struct name; it goes into a GraphQL query.
  assert.throws(() => defineApp({ ...config, appType: 'X\" } } {' }), /appType must be a Move struct name/);
  let body;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, init) => { body = JSON.parse(init.body); return new Response(JSON.stringify({ data: { objects: { pageInfo: { hasNextPage: false }, nodes: [] } } })); };
  try { assert.equal(await defineApp(config).ownerOf(A), null); } finally { globalThis.fetch = realFetch; }
  assert.match(body.variables.type, /::session::Session<.*::subscription::Subscription>$/);
  assert.doesNotMatch(body.query, /Subscription/);

  // Amounts are bigints. A plain number gets a clear message instead of a TypeError.
  const app = defineApp(config, { client: {} });
  const base = { owner: B, agent: C, maxSpend: 1000n, perWindow: 2000n, days: 7 };
  await assert.rejects(app.openTx({ ...base, maxSpend: 1000 }), /maxSpend must be a bigint .* write 1000n/);
  await assert.rejects(app.openTx({ ...base, perWindow: '2000' }), /perWindow must be a bigint/);
  await assert.rejects(app.openTx({ ...base, lifetimeCap: 5 }), /lifetimeCap must be a bigint/);
  await assert.rejects(app.openTx({ ...base, fund: 5 }), /fund must be a bigint/);
  await assert.rejects(app.topUpTx({ owner: B, upTo: 5 }), /upTo must be a bigint/);
  const { key } = newSessionKey();
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 5, requestId: 'charge-0001' }), /amount must be a bigint/);
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 0n, requestId: 'charge-0001' }), /amount must be above 0/);
  const s = { id: A, owner: B, agent: C, state: 'on', allowance: { id: A, capId: B }, maxSpend: 10n, expiresMs: Date.now() + 1e6 };
  const { Transaction } = await import('@mysten/sui/transactions');
  assert.throws(() => app.spendArgs(new Transaction(), s, 5), /amount must be a bigint/);
  assert.throws(() => app.spendArgs(new Transaction(), null, 5n), /No session/);

  // manageTx: a mistyped action, or no session, builds nothing. It used to pause and leave the allowance live.
  assert.throws(() => app.manageTx(s, 'revok'), /action is 'pause', 'resume', 'revoke' or \{ maxSpend \}/);
  assert.throws(() => app.manageTx(s, { maxSpend: 5 }), /maxSpend must be a bigint/);
  assert.throws(() => app.manageTx(s, { maxSpend: 0n }), /above 0/);
  assert.throws(() => app.manageTx(null, 'revoke'), /No session to manage/);
  assert.ok(app.manageTx(s, 'revoke'));
  const bet = { id: A, owner: B, wrapper: C, allowance: { id: A, capId: B } };
  assert.throws(() => betManage(bet, 'revok'), /action is 'pause', 'resume', 'revoke' or 'return'/);
  assert.throws(() => betManage(null, 'pause'), /No session to manage/);

  // Refusals in words, with the chain's own code kept.
  assert.equal(why({ MoveAbort: { abortCode: '3', location: { module: 'session', functionName: 'spend' } } }), 'the session is paused (abort code: 3, in session::spend)');
  assert.match(why({ MoveAbort: { abortCode: '1383', location: { module: 'allowance', functionName: 'withdraw' }, cleverError: { constantName: 'EExceedsRateLimit' } } }), /^over this window's limit.*sui::allowance::EExceedsRateLimit/);
  assert.match(why(new Error('Transaction resolution failed: Insufficient address balance ... requires 100 but only 7 is available')), /holds less than this needs \(100 needed, 7 there\)/);
});

test('init refuses the names that do not compile', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'init-'));
  const init = (n) => { try { execFileSync('node', [new URL('../dist/cli.js', import.meta.url).pathname, 'init', n], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }); return 'made'; } catch (e) { return String(e.stderr); } };
  for (const n of ['destination', 'session', 'clock', 'balance', 'allowance', 'registry', 'scenario', 'std', 'sui', 'vector', 'tx_context']) assert.match(init(n), /clashes with a name the starter already uses/, n);
  for (const n of ['move', 'struct', 'match']) assert.match(init(n), /is a Move keyword/, n);
  assert.equal(init('coin_tips'), 'made');
});

// Sign in from another device (0.7.0).
test('a sign-in link names the key, keeps the page, opens in Slush, and reads back the same', async () => {
  const { signInRequest, readSignIn, pairingCode, slushLink } = await import('../dist/index.js');
  const agent = '0x' + '1f'.repeat(32);
  const r = signInRequest({ approveUrl: 'https://shop.example/approve?plan=pro', agent, device: 'Chrome on Mac' });
  const u = new URL(r.url);
  assert.equal(u.origin + u.pathname, 'https://shop.example/approve');
  assert.equal(u.searchParams.get('plan'), 'pro');
  assert.equal(u.searchParams.get('agent'), agent);
  assert.equal(r.slushUrl, `https://my.slush.app/browse/${encodeURIComponent(r.url)}`);
  assert.equal(slushLink(r.url), r.slushUrl);
  assert.match(r.code, /^\d{3} \d{3}$/);
  assert.equal(pairingCode(agent), r.code);
  assert.notEqual(pairingCode('0x' + '2e'.repeat(32)), r.code);
  // The approve page reads the same key, name and code, from the link or from the Slush wrapper's inner page.
  assert.deepEqual(readSignIn(r.url), { agent, device: 'Chrome on Mac', code: r.code });
  assert.deepEqual(readSignIn(new URL(decodeURIComponent(r.slushUrl.split('/browse/')[1])).searchParams), { agent, device: 'Chrome on Mac', code: r.code });
});

test('a sign-in link refuses what it should, and a device name is only ever plain words', async () => {
  const { signInRequest, readSignIn } = await import('../dist/index.js');
  const agent = '0x' + '1f'.repeat(32);
  assert.throws(() => signInRequest({ approveUrl: 'http://shop.example/approve', agent }), /https/);
  assert.throws(() => signInRequest({ approveUrl: 'javascript:alert(1)', agent }), /https/);
  assert.throws(() => signInRequest({ approveUrl: 'shop.example/approve', agent }), /full URL/);
  assert.throws(() => signInRequest({ approveUrl: 'https://shop.example/approve', agent: '0x1f' }), /full Sui address/);
  assert.throws(() => readSignIn('https://shop.example/approve'), /full Sui address/);
  assert.throws(() => readSignIn('https://shop.example/approve?agent=0xzz'), /full Sui address/);
  assert.ok(signInRequest({ approveUrl: 'http://localhost:3000/approve', agent }).url.startsWith('http://localhost:3000/'));
  const r = signInRequest({ approveUrl: 'https://shop.example/approve', agent, device: '<img src=x onerror=alert(1)> Robot\u0000 arm   number 7, kitchen and a very long tail' });
  assert.doesNotMatch(r.device, /[<>=\u0000]/);
  assert.ok(r.device.length <= 40, r.device);
  assert.match(r.device, /^img src x onerror alert\(1\) Robot arm/);
  // A link with a hostile name reads back cleaned too.
  const u = new URL(r.url); u.searchParams.set('device', '"><script>x</script>');
  assert.doesNotMatch(readSignIn(u.toString()).device, /[<>"]/);
  assert.equal(signInRequest({ approveUrl: 'https://shop.example/approve?device=old', agent }).device, null);
  assert.equal(new URL(signInRequest({ approveUrl: 'https://shop.example/approve?device=old', agent }).url).searchParams.get('device'), null);
});

test('the QR code, as a picture and as terminal text, scans back to exactly the Slush link', async () => {
  const { signInRequest, qrCode } = await import('../dist/index.js');
  const decodeQR = (await import('qr/decode.js')).default ?? (await import('qr/decode.js')).decodeQR;
  const { slushUrl } = signInRequest({ approveUrl: 'https://shop.example/approve', agent: '0x' + '1f'.repeat(32), device: 'Robot 7' });
  // Paint a grid of dark cells (true) as a black-on-white image, 6 px a cell with a white margin, and scan it.
  const scan = (dark) => {
    const S = 6, M = 4, n = dark.length, w = (n + 2 * M) * S;
    const data = new Uint8ClampedArray(w * w * 4).fill(255);
    for (let y = 0; y < n; y++) for (let x = 0; x < dark[y].length; x++) if (dark[y][x])
      for (let dy = 0; dy < S; dy++) for (let dx = 0; dx < S; dx++) { const i = (((y + M) * S + dy) * w + (x + M) * S + dx) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
    return decodeQR({ width: w, height: w, data });
  };
  // SVG: every dark cell is a 1x1 square in the path.
  const svg = qrCode(slushUrl, 'svg');
  assert.match(svg, /^<svg [^>]*viewBox="0 0 (\d+) \1"/);
  const size = Number(/viewBox="0 0 (\d+)/.exec(svg)[1]);
  const fromSvg = Array.from({ length: size }, () => Array(size).fill(false));
  // Each cell is a subpath: an absolute (M) or relative (m) move to its corner, then a 1x1 square closed with Z, which
  // returns the pen to that corner.
  let px = 0, py = 0, cells = 0;
  for (const m of /d="([^"]+)"/.exec(svg)[1].matchAll(/([Mm])(-?\d+) (-?\d+)/g)) {
    if (m[1] === 'M') { px = Number(m[2]); py = Number(m[3]); } else { px += Number(m[2]); py += Number(m[3]); }
    fromSvg[py][px] = true; cells++;
  }
  assert.ok(cells > 300, `only ${cells} cells read from the svg`);
  assert.equal(scan(fromSvg), slushUrl);
  // Text: two rows a line; a full block is light on both, a space dark on both (light on a dark terminal).
  const text = qrCode(slushUrl, 'text').split('\n').filter(Boolean);
  const top = { '█': false, '▀': false, '▄': true, ' ': true }, bottom = { '█': false, '▀': true, '▄': false, ' ': true };
  const fromText = text.flatMap((line) => [[...line].map((c) => top[c]), [...line].map((c) => bottom[c])]);
  assert.ok(fromText.every((row) => row.every((v) => typeof v === 'boolean')), 'only block characters');
  assert.equal(scan(fromText), slushUrl);
  assert.throws(() => qrCode(slushUrl, 'png'), /svg/);
});

test('the wallet that approved a key is read from Opened events: this app, this key, and refusing two', async () => {
  const { ownersFromOpened } = await import('../dist/app.js');
  const app = '0x' + 'ab'.repeat(32) + '::shop::Shop';
  const agent = '0x' + '1f'.repeat(32), other = '0x' + '2e'.repeat(32);
  const ev = (o) => ({ contents: { json: { session: '0x' + '5'.repeat(64), owner: A, agent, app: app.slice(2), coin: '0x2::sui::SUI', max_spend: '1', expires_ms: '1', ...o } } });
  assert.deepEqual(ownersFromOpened([ev({})], agent, app), [A]);
  assert.deepEqual(ownersFromOpened([ev({ agent: other })], agent, app), []);
  assert.deepEqual(ownersFromOpened([ev({ app: ('cd'.repeat(32)) + '::shop::Shop' })], agent, app), []);
  assert.deepEqual(ownersFromOpened([ev({ app: ('ab'.repeat(32)) + '::shop::Other' })], agent, app), []);
  assert.deepEqual(ownersFromOpened([ev({}), ev({}), ev({ owner: B })], agent, app).sort(), [A, B].sort());
  assert.deepEqual(ownersFromOpened([ev({ owner: 'nope' }), { contents: null }, null], agent, app), []);
  assert.deepEqual(ownersFromOpened(null, agent, app), []);
});

test('a wait in which Sui never answers says so, instead of "nobody approved"', async () => {
  const { defineApp } = await import('../dist/index.js');
  const app = defineApp({ package: '0x' + 'ab'.repeat(32), module: 'shop', coinType: '0x2::sui::SUI', network: 'localnet', sessions: { package: '0x' + 'cd'.repeat(32), registry: '0x' + 'ef'.repeat(32) } }, { graphqlUrl: 'http://127.0.0.1:1/graphql' });
  await assert.rejects(app.waitForSession('0x' + '1f'.repeat(32), { timeoutMs: 1500, everyMs: 1000 }), /Could not read new sessions from Sui/);
  await assert.rejects(app.waitForSession('0x1f'), /complete Sui address/);
  await assert.rejects(app.waitForSession('0x' + '1f'.repeat(32), { owner: 'me' }), /owner must be a complete Sui address/);
});

// A chain that builds, simulates and runs one app's charges, enough for act() to go all the way.
async function chainWithSession({ agent, epoch = 10n }) {
  const { bcs } = await import('@mysten/sui/bcs');
  const { Transaction, Inputs } = await import('@mysten/sui/transactions');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64), CAP = '0x' + '4'.repeat(64), ALLOWANCE = '0x' + '5'.repeat(64), SESSION = '0x' + '6'.repeat(64);
  const config = { package: P, module: 'subscription', coinType: '0x2::sui::SUI', sessions: { package: P, registry: R } };
  const app = `${P}::subscription::Subscription`;
  const chain = { sent: [], sims: 0, gas: 10n ** 9n, sim: null, onSend: null, ran: new Map(), fails: () => false, coinMoves: false, CHAIN: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S' };
  const ok = { status: { success: true, error: null } };
  chain.client = {
    // What a node does for tx.build: fill in the gas and the shared objects.
    core: { resolveTransactionPlugin: () => async (data, _o, next) => {
      data.gasData.budget ??= '5000000'; data.gasData.price ??= '1000'; data.gasData.payment ??= [{ objectId: A, version: String(chain.coinMoves ? chain.ran.size + 1 : 1), digest: '11111111111111111111111111111111' }];
      data.inputs.forEach((x, i) => { if (x.UnresolvedObject) data.inputs[i] = Inputs.SharedObjectRef({ objectId: x.UnresolvedObject.objectId, initialSharedVersion: 1, mutable: true }); });
      await next();
    } },
    simulateTransaction: async ({ transaction }) => {
      if (!(transaction instanceof Uint8Array)) return { commandResults: [{ returnValues: [{ bcs: bcs.vector(bcs.Address).serialize([SESSION]).toBytes() }] }] };
      chain.sims++;
      return chain.sim ? { FailedTransaction: { status: { success: false, error: chain.sim } } } : { Transaction: ok };
    },
    getObjects: async ({ objectIds }) => ({ objects: objectIds.map((id) => id === SESSION
      ? { objectId: id, type: `${P}::session::Session<${app}>`, json: { owner: B, agent, max_spend: '100', expires_ms: String(Date.now() + 1e9), paused: false, spends: '0', total_spent: '0', allowance_name: 'n' } }
      : { objectId: id, json: { settings: { name: 'n', funder: B, spender: agent, app: { name: app }, lifetime_cap: '1000', expiration_timestamp_ms: null } } }) }),
    listOwnedObjects: async () => ({ objects: [{ objectId: CAP, json: { allowance: ALLOWANCE } }], hasNextPage: false }),
    getBalance: async () => ({ balance: { addressBalance: String(chain.gas), coinBalance: '0', balance: String(chain.gas) } }),
    // Runs a transaction once, as Sui does: the same one again gets the first answer.
    getTransaction: async ({ digest }) => { if (!chain.ran.has(digest)) throw Object.assign(new Error('Transaction not found'), { reason: 'notFound' }); return chain.ran.get(digest); },
    executeTransaction: async (o) => {
      chain.sent.push(o);
      if (chain.onSend) await chain.onSend();
      const digest = await Transaction.from(o.transaction).getDigest();
      if (!chain.ran.has(digest)) chain.ran.set(digest, chain.fails() ? { $kind: 'FailedTransaction', FailedTransaction: { digest, effects: { status: { success: false } } } } : { $kind: 'Transaction', Transaction: { digest, effects: ok } });
      return chain.ran.get(digest);
    },
    waitForTransaction: async () => ({}),
    ledgerService: ledger({ tx: () => { throw notFound({ epoch, ms: Date.now(), lowest: 0n }); }, info: () => ({ epoch, checkpointHeight: 500n, chainId: chain.CHAIN }) }),
  };
  return { chain, config, P, ALLOWANCE, SESSION };
}

test('a request that failed on chain is retried as a new transaction', async () => {
  const { defineApp, newSessionKey } = await import('../dist/index.js');
  const { key } = newSessionKey();
  const { chain, config } = await chainWithSession({ agent: key.toSuiAddress() });
  const paid = () => [...chain.ran.values()].filter((r) => r.$kind === 'Transaction').length;
  const charge = (client, store, requestId) => defineApp(config, { client, store }).act({ signer: key, owner: B, fn: 'charge', amount: 5n, requestId });

  // The stand-in chain names the same coin every time, like a key that pays from its address balance names none. Built
  // from the id alone, the retry would be the same transaction and get the same failure back.
  const store = memoryStore();
  chain.fails = () => true;
  await assert.rejects(charge(chain.client, store, 'again-0001'), /failed on chain/);
  await assert.rejects(charge(chain.client, store, 'again-0001'), /failed on chain/);
  chain.fails = () => false;
  const d = await charge(chain.client, store, 'again-0001');
  assert.equal(await charge(chain.client, store, 'again-0001'), d);
  assert.equal(chain.ran.size, 3);
  assert.equal(paid(), 1);
});

test('two processes retrying one failed request charge it once', async () => {
  const { defineApp, newSessionKey } = await import('../dist/index.js');
  const { key } = newSessionKey();
  const { chain, config } = await chainWithSession({ agent: key.toSuiAddress() });
  const paid = () => [...chain.ran.values()].filter((r) => r.$kind === 'Transaction').length;
  const charge = (client, store, requestId) => defineApp(config, { client, store }).act({ signer: key, owner: B, fn: 'charge', amount: 5n, requestId });
  chain.coinMoves = true;   // the key pays with its own coin, whose version changes with every transaction

  // Two processes on one store: the first attempt failed and its process died before writing that down. One of the two
  // reads "failed", then stops for a while just before it writes; the other goes ahead and is paid.
  chain.fails = () => true;
  const shared = memoryStore(), id = 'two-procs-1';
  const dies = { ...shared, put: async (k, v) => { if (v.state === 'failed') throw new Error('killed'); return shared.put(k, v); }, delete: async () => { throw new Error('killed'); } };
  await assert.rejects(charge(chain.client, dies, id), /killed/);
  chain.fails = () => false;
  const before = paid();
  // oneAtATime queues one key's calls in one process, so the second copy of the module stands for the second process.
  const other = await import('../dist/app.js?second');
  let stopped, go;
  const atWrite = new Promise((r) => { stopped = r; }), resume = new Promise((r) => { go = r; });
  let held = false;
  const hold = (f) => async (k, v) => { if (!held && (f === 'delete' || v?.state === 'failed')) { held = true; stopped(); await resume; } return shared[f](k, v); };
  const slow = other.defineApp(config, { client: chain.client, store: { ...shared, put: hold('put'), delete: hold('delete') } }).act({ signer: key, owner: B, fn: 'charge', amount: 5n, requestId: id });
  await atWrite;
  const quick = await charge(chain.client, shared, id);
  go();
  assert.equal(await slow, quick);
  assert.equal(paid(), before + 1);
});

test('the app pays the gas: the sponsor signs first, both signatures are recorded, a retry asks for nothing', async () => {
  const { defineApp, gasSponsor, newSessionKey } = await import('../dist/index.js');
  const { Transaction } = await import('@mysten/sui/transactions');
  const { toBase64 } = await import('@mysten/sui/utils');
  const { verifyTransactionSignature } = await import('@mysten/sui/verify');
  const { key } = newSessionKey(), { key: gas } = newSessionKey(), { key: other } = newSessionKey();
  const { chain, config } = await chainWithSession({ agent: key.toSuiAddress() });
  const store = memoryStore(), records = [];
  const watched = { ...store, create: async (k, v) => { records.push(v); return store.create(k, v); } };
  const real = gasSponsor(config, { signer: gas, functions: ['charge'], maxGas: 5_000_000n, client: chain.client });
  let sign = real.sign, keySigned = 0;
  const signer = Object.assign(Object.create(key), { toSuiAddress: () => key.toSuiAddress(), signTransaction: (b) => { keySigned++; return key.signTransaction(b); } });
  const app = defineApp(config, { client: chain.client, store: watched, sponsor: { address: real.address, sign: (o) => sign(o) } });
  const pay = (requestId, o = {}) => app.act({ signer, owner: B, fn: 'charge', amount: 5n, requestId, ...o });

  // The whole way through.
  await pay('paid-0001');
  const { transaction, signatures } = chain.sent[0];
  const d = Transaction.from(transaction).getData();
  assert.equal(d.gasData.owner, gas.toSuiAddress());
  assert.deepEqual(d.gasData.payment, []);
  assert.equal(signatures.length, 2);
  await verifyTransactionSignature(transaction, signatures[0], { offline: true, address: key.toSuiAddress() });
  await verifyTransactionSignature(transaction, signatures[1], { offline: true, address: gas.toSuiAddress() });
  assert.equal(records[0].sponsorSignature, signatures[1]);

  // Every way the sponsor can fail: the key signs nothing, nothing is recorded or sent, and the id still works after.
  const before = [keySigned, records.length, chain.sent.length];
  const fails = async (f, why) => { sign = f; await assert.rejects(pay('paid-0002'), why); assert.deepEqual([keySigned, records.length, chain.sent.length], before); };
  await fails(() => { throw new Error('over the daily limit'); }, /The sponsor did not sign for the gas: over the daily limit\. The session key signed nothing/);
  await fails(async () => undefined, /returned no signature/);
  await fails(async () => 'nonsense', /its signature is not 0x/);
  await fails(async ({ bytes }) => (await other.signTransaction(bytes)).signature, /its signature is not 0x/);
  await fails(async ({ bytes }) => (await gas.signPersonalMessage(bytes)).signature, /its signature is not 0x/);
  // It cannot swap the transaction either: it gets a copy.
  await fails(async ({ bytes }) => { bytes.fill(0); return (await gas.signTransaction(bytes)).signature; }, /its signature is not 0x/);
  chain.gas = 4_999_999n;
  await fails(real.sign, /has 4999999 MIST in its address balance and this needs 5000000/);
  chain.gas = 10n ** 9n;
  sign = real.sign;
  await pay('paid-0002');

  // Signed and recorded, then the send fails and the sponsor disappears. The retry sends the same bytes and signatures.
  chain.onSend = () => { throw new Error('socket hang up'); };
  await assert.rejects(pay('paid-0003'), /No answer from Sui/);
  chain.onSend = null;
  sign = () => { throw new Error('gone'); };
  const n = chain.sent.length;
  await pay('paid-0003');
  assert.equal(chain.sent.length, n + 1);
  assert.equal(toBase64(chain.sent[n].transaction), toBase64(chain.sent[n - 1].transaction));
  assert.deepEqual(chain.sent[n].signatures, chain.sent[n - 1].signatures);
  assert.equal(chain.sent[n].signatures.length, 2);

  // Another process signs and records the same request while the sponsor refuses this one: its answer, not "nothing ran".
  const second = await import('../dist/app.js?paying');
  let theirs;
  sign = async () => { theirs = await second.defineApp(config, { client: chain.client, store: watched, sponsor: real }).act({ signer: key, owner: B, fn: 'charge', amount: 5n, requestId: 'paid-0005' }); throw new Error('over the limit'); };
  assert.equal(await pay('paid-0005'), theirs);

  // Failed on chain, then retried in the same epoch: with no gas coin to tell them apart, still a new transaction.
  sign = real.sign;
  chain.fails = () => true;
  await assert.rejects(pay('paid-0006'), /failed on chain/);
  chain.fails = () => false;
  await pay('paid-0006');

  // The key cannot be its own sponsor, and a bad sponsor is refused at the start.
  const self = defineApp(config, { client: chain.client, sponsor: { address: key.toSuiAddress(), sign: real.sign } });
  await assert.rejects(self.act({ signer, owner: B, fn: 'charge', amount: 5n, requestId: 'paid-0004' }), /must be a different address/);
  assert.throws(() => defineApp(config, { sponsor: { address: 'nope', sign: real.sign } }), /sponsor needs an address/);
  assert.throws(() => defineApp(config, { sponsor: { address: real.address } }), /sign function/);

  // Without a sponsor nothing changes: one signature, the key's own coin, and the record 0.7.0 wrote.
  const plain = defineApp(config, { client: chain.client, store: watched });
  await plain.act({ signer, owner: B, fn: 'charge', amount: 5n, requestId: 'own-gas-0001' });
  const last = chain.sent.at(-1);
  assert.equal(last.signatures.length, 1);
  assert.equal(Transaction.from(last.transaction).getData().gasData.payment.length, 1);
  assert.deepEqual(Object.keys(records.at(-1)), ['state', 'digest', 'print', 'bytes', 'signature', 'expires', 'from', 'agent']);
});

test('a sponsor that never answers is given up on after 30 seconds', async (t) => {
  const { sponsorSignature } = await import('../dist/sponsor.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = false;
  const waiting = sponsorSignature({ address: A, sign: ({ signal }) => { signal.addEventListener('abort', () => { aborted = true; }); return new Promise(() => {}); } }, new Uint8Array([1]));
  t.mock.timers.tick(30_000);
  await assert.rejects(waiting, /no answer in 30 seconds.*nothing was spent/);
  assert.ok(aborted);
});

test('gasSponsor pays only for what act() builds', async () => {
  const { gasSponsor, newSessionKey } = await import('../dist/index.js');
  const { Transaction, Inputs } = await import('@mysten/sui/transactions');
  const { key } = newSessionKey(), { key: gas } = newSessionKey();
  const { chain, config, P, ALLOWANCE, SESSION } = await chainWithSession({ agent: key.toSuiAddress() });
  const SUI = '0x2::sui::SUI', G = gas.toSuiAddress();
  let signed = 0;
  const signer = { toSuiAddress: () => G, signTransaction: (b) => { signed++; return gas.signTransaction(b); } };
  const asks = [];
  let allow = true;
  const make = (o = {}) => gasSponsor(config, { signer, functions: ['charge', `${C}::price::read`], maxGas: 5_000_000n, client: chain.client, allow: (a) => { asks.push(a); return allow; }, ...o });
  const shared = (tx, id) => tx.object(Inputs.SharedObjectRef({ objectId: id, initialSharedVersion: 1, mutable: true }));
  const draw = (tx, over = {}) => tx.withdrawal({ from: 'allowance', allowance: ALLOWANCE, funder: B, amount: 5n, type: SUI, ...over });
  const charge = (tx, { fn = 'charge', pkg = P, w, more = [], types = [SUI] } = {}) => tx.moveCall({ target: `${pkg}::subscription::${fn}`, typeArguments: types, arguments: [shared(tx, SESSION), shared(tx, ALLOWANCE), w ?? draw(tx), ...more, tx.object(Inputs.SharedObjectRef({ objectId: '0x6', initialSharedVersion: 1, mutable: false }))] });
  const bytes = async (build = charge, { sender = key.toSuiAddress(), owner = G, payment = [], budget = 5_000_000n, min = 10, max = 11, chainId = chain.CHAIN, expiration } = {}) => {
    const tx = new Transaction();
    tx.setSender(sender); tx.setGasOwner(owner); tx.setGasPayment(payment); tx.setGasBudget(budget); tx.setGasPrice(1000);
    tx.setExpiration(expiration ?? { ValidDuring: { minEpoch: String(min), maxEpoch: String(max), minTimestamp: null, maxTimestamp: null, chain: chainId, nonce: 7 } });
    build(tx);
    return tx.build();
  };

  const good = await bytes();
  assert.equal(await make().sign({ bytes: good }), (await gas.signTransaction(good)).signature);
  assert.deepEqual(asks[0], { sender: key.toSuiAddress(), owner: B, fn: 'charge', amount: 5n, gasBudget: 5_000_000n, digest: await Transaction.from(good).getDigest() });
  // A Node Buffer that changes while it is being checked: what was checked is what gets signed.
  const buffer = Buffer.from(good), reused = make({ allow: () => { buffer.fill(0); return true; } });
  assert.equal(await reused.sign({ bytes: buffer }), (await gas.signTransaction(good)).signature);
  // A helper call it was told about, as `extra` may add.
  await make().sign({ bytes: await bytes((tx) => charge(tx, { more: [tx.moveCall({ target: `${C}::price::read` })] })) });

  signed = 0;
  const refuse = async (b, why, o) => { await assert.rejects(make(o).sign({ bytes: await b }), why); assert.equal(signed, 0); };
  // The sponsor as the sender: its one signature would be enough to run anything it has.
  await refuse(bytes(charge, { sender: G }), /sender must be a session key/);
  await refuse(bytes(charge, { owner: A }), /another gas owner/);
  await refuse(bytes(charge, { payment: [{ objectId: A, version: '1', digest: '11111111111111111111111111111111' }] }), /not from a coin/);
  await refuse(bytes(charge, { budget: 5_000_001n }), /may cost 5000001 MIST of gas, and the most allowed is 5000000/);
  // Its money, by each road a transaction has to it.
  await refuse(bytes((tx) => charge(tx, { more: [tx.gas] })), /gas coin/);
  await refuse(bytes((tx) => { charge(tx); tx.transferObjects([tx.gas], A); }), /gas coin/);
  await refuse(bytes((tx) => charge(tx, { w: tx.withdrawal({ from: 'sponsor', amount: 5n, type: SUI }) })), /must spend one allowance/);
  await refuse(bytes((tx) => charge(tx, { more: [tx.withdrawal({ from: 'sponsor', amount: 5n, type: SUI })] })), /must spend one allowance/);
  await refuse(bytes((tx) => charge(tx, { w: draw(tx, { funder: G }) })), /sponsor's own allowance/);
  // Anything that is not the app's one action.
  await refuse(bytes((tx) => charge(tx, { fn: 'open' })), /not one of the functions paid for/);
  await refuse(bytes((tx) => charge(tx, { pkg: C })), /not one of the functions paid for/);
  await refuse(bytes((tx) => { charge(tx); charge(tx); }), /more than one action/);
  await refuse(bytes((tx) => charge(tx, { types: ['0x3::x::X'] })), /another coin/);
  await refuse(bytes((tx) => { charge(tx); tx.moveCall({ target: `${C}::other::thing` }); }), /not one of the functions paid for/);
  await refuse(bytes((tx) => { charge(tx); tx.splitCoins(tx.objectRef({ objectId: A, version: '1', digest: '11111111111111111111111111111111' }), [1n]); }), /SplitCoins is not something/);
  await refuse(bytes((tx) => tx.moveCall({ target: `${C}::price::read` })), /calls none of the functions/);
  // Only now, only here. One valid from a later epoch could be saved up.
  await refuse(bytes(charge, { min: 11, max: 12 }), /valid from epoch 11 to 12, and it is epoch 10/);
  await refuse(bytes(charge, { min: 8, max: 9 }), /valid from epoch 8 to 9/);
  await refuse(bytes(charge, { chainId: '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD' }), /another network/);
  await refuse(bytes(charge, { expiration: { None: true } }), /no epoch limits/);
  await refuse(bytes(charge, { expiration: { Epoch: '11' } }), /no epoch limits/);
  await refuse(Promise.resolve(new Uint8Array([1, 2, 3])), /not a transaction's bytes/);
  await refuse(Promise.resolve('AAAA'), /pass the transaction's bytes/);
  // Would fail on chain, which still costs gas; no money for it; and the app's own no, which must be a plain true to pass.
  chain.sim = { message: 'boom' }; await refuse(Promise.resolve(good), /Sui would refuse it: boom/); chain.sim = null;
  chain.gas = 1n; await refuse(Promise.resolve(good), /has 1 MIST/); chain.gas = 10n ** 9n;
  for (allow of [false, undefined, 'yes']) await refuse(Promise.resolve(good), /own limit said no/);

  assert.throws(() => make({ maxGas: 0n }), /maxGas/); assert.throws(() => make({ maxGas: 5 }), /maxGas/);
  assert.throws(() => make({ functions: [] }), /functions lists/); assert.throws(() => make({ functions: ['charge', 'no good'] }), /functions has/);
});

// Everything a bet talks to, stood in for: the price page, the gas station and the coin index over HTTP, and a chain
// that runs a transaction once and says what happened. No Predict market is involved.
async function venue({ agent }) {
  const { createServer } = await import('node:http');
  const { bcs } = await import('@mysten/sui/bcs');
  const { Transaction, Inputs } = await import('@mysten/sui/transactions');
  const { fromBase64 } = await import('@mysten/sui/utils');
  const c = await import('../dist/constants.js');
  const PLAN = '0x' + '6'.repeat(64), CAP = '0x' + '4'.repeat(64), ALLOWANCE = '0x' + '5'.repeat(64), GAS = '0x' + '7'.repeat(64);
  const v = { ran: new Map(), fails: () => false, answer: null, sims: 0 };
  const Queued = bcs.struct('BetQueued', { plan: bcs.Address, owner: bcs.Address, wrapper: bcs.Address, market: bcs.Address, record: bcs.u64(), total_debit: bcs.u64(), budget: bcs.u64(), order_fee: bcs.u64(), application_fee: bcs.u64(), min_quantity: bcs.u64() });
  const run = async (bytes) => {
    const digest = await Transaction.from(bytes).getDigest();
    if (!v.ran.has(digest)) v.ran.set(digest, v.fails()
      ? { $kind: 'FailedTransaction', FailedTransaction: { digest, effects: { status: { success: false } } } }
      : { $kind: 'Transaction', Transaction: { digest, effects: { status: { success: true } }, events: [{ eventType: `${c.SESSION_TYPE_PACKAGE}::prediction_agent::BetQueued`, bcs: Queued.serialize({ plan: PLAN, owner: B, wrapper: A, market: A, record: BigInt(v.ran.size + 1), total_debit: 2_999_400n, budget: 2_940_000n, order_fee: 30_000n, application_fee: 0n, min_quantity: 0n }).toBytes() }] } });
    return digest;
  };
  v.bets = () => [...v.ran.values()].filter((r) => r.$kind === 'Transaction').length;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const x of req) body += x;
    const send = (status, j) => { res.statusCode = status; res.end(JSON.stringify(j)); };
    if (req.url.startsWith('/api/prediction-agent/quote')) return send(200, quote());
    if (req.url === '/status') return send(200, { address: C, network: 'mainnet' });
    // One coin, whose version moves with every transaction, as a real gas coin's does.
    if (req.url === '/graphql') return send(200, { data: { address: { objects: { nodes: [{ address: GAS, version: v.ran.size + 1, digest: '11111111111111111111111111111111', contents: { json: { balance: '9000000000' } } }] } } } });
    if (req.url === '/sponsor?dryRun=true') return send(200, { dryRun: true });
    const bytes = fromBase64(JSON.parse(body).txBytes);
    if (v.answer) { const [status, j] = await v.answer(() => run(bytes)); return send(status, j); }
    return send(200, { digest: await run(bytes) });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  v.close = () => server.close();
  const look = (digest) => { if (!v.ran.has(digest)) throw Object.assign(new Error('Transaction not found'), { reason: 'notFound' }); return v.ran.get(digest); };
  const client = {
    core: { resolveTransactionPlugin: () => async (data, _o, next) => {
      data.gasData.price ??= '1000';
      data.inputs.forEach((x, i) => { if (x.UnresolvedObject) data.inputs[i] = Inputs.SharedObjectRef({ objectId: x.UnresolvedObject.objectId, initialSharedVersion: 1, mutable: true }); });
      await next();
    } },
    simulateTransaction: async ({ transaction }) => {
      if (!(transaction instanceof Uint8Array)) return { commandResults: [{ returnValues: [{ bcs: bcs.vector(bcs.Address).serialize([PLAN]).toBytes() }] }] };
      v.sims++;
      return { Transaction: { status: { success: true } } };
    },
    getObject: async ({ objectId }) => ({ object: objectId === PLAN
      ? { json: { wrapper: A, allowance_name: 'n', policy: { owner: B, agent, max_bet: '5000000', max_week: '50000000', spent: '0', week: '0', starts_ms: String(Date.now() - 1000), expires_ms: String(Date.now() + 1e9), paused: false, bets: '0', total_spent: '0' } } }
      // The market's expiry is the quote's close, which moves with the clock.
      : { type: c.BTC_MARKET_TYPE, json: { propbook_underlying_id: 1, get expiry() { return v.closes; } } } }),
    getObjects: async ({ objectIds }) => ({ objects: objectIds.map((id) => ({ objectId: id, json: { settings: { name: 'n', funder: B, spender: agent, app: { name: c.SESSION_APP }, lifetime_cap: '1000', expiration_timestamp_ms: null } } })) }),
    listOwnedObjects: async () => ({ objects: [{ objectId: CAP, json: { allowance: ALLOWANCE } }], hasNextPage: false }),
    getBalance: async () => ({ balance: { addressBalance: '50000000', coinBalance: '0', balance: '50000000' } }),
    getTransaction: async ({ digest }) => look(digest),
    waitForTransaction: async ({ digest }) => look(digest),
    ledgerService: ledger({ tx: () => { throw notFound({ epoch: 10n, ms: Date.now(), lowest: 0n }); } }),
  };
  const url = `http://127.0.0.1:${server.address().port}`;
  // Reads each quote as it goes by, so the market agrees with it.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => { const r = await realFetch(u, o); if (String(u).includes('/prediction-agent/quote')) v.closes = Date.parse((await r.clone().json()).closesAt); return r; };
  const close = v.close; v.close = () => { globalThis.fetch = realFetch; close(); };
  v.options = (o = {}) => ({ site: url, gasUrl: url, graphqlUrl: `${url}/graphql`, client, ...o });
  v.client = client;
  return v;
}
test('a bet that failed on chain, retried twice at once: one bet, even when one node answers late', async () => {
  const { session } = Session.create();
  const v = await venue({ agent: session.address });
  try {
    const store = memoryStore(), id = 'late-reply-1', bet = { side: 'up', usd: 3, requestId: id };
    const quick = new Session(session.signer, v.options({ store })).setOwner(B);
    v.fails = () => true;
    await assert.rejects(quick.bet(bet), /did not confirm/);
    v.fails = () => false;
    // The second process asks a node that takes its time to say "failed".
    let asked, reply;
    const isAsked = new Promise((r) => { asked = r; }), mayReply = new Promise((r) => { reply = r; });
    let first = true;
    const lagging = { ...v.client, getTransaction: async (o) => { const r = await v.client.getTransaction(o); if (first) { first = false; asked(); await mayReply; } return r; } };
    const slow = new Session(session.signer, v.options({ store, client: lagging })).setOwner(B).bet(bet);
    await isAsked;
    const a = await quick.bet(bet);
    reply();
    const b = await slow;
    assert.equal(v.bets(), 1);
    assert.equal(b.digest, a.digest);
    assert.equal((await quick.bet(bet)).digest, a.digest);
    assert.equal(v.bets(), 1);
  } finally { v.close(); }
});

test('a bet the gas station refused, then found on chain, is not placed again', async () => {
  const { session: { signer, address } } = Session.create();
  const v = await venue({ agent: address });
  try {
    const session = new Session(signer, v.options({ store: memoryStore() })).setOwner(B);
    // Refused for real: nothing ran, and the same id places the bet when the station is back.
    v.answer = async () => [429, { error: 'slow down' }];
    await assert.rejects(session.bet({ side: 'up', usd: 3, requestId: 'refused-0001' }), /refused this before it ran/);
    v.answer = null;
    assert.equal((await session.bet({ side: 'up', usd: 3, requestId: 'refused-0001' })).state, 'queued');
    assert.equal(v.bets(), 1);
    // No answer at all, though the bet ran: the retry finds it.
    v.answer = async (run) => { await run(); return [502, {}]; };
    await assert.rejects(session.bet({ side: 'up', usd: 3, requestId: 'lost-reply-1' }), /did not say whether/);
    v.answer = null;
    assert.equal((await session.bet({ side: 'up', usd: 3, requestId: 'lost-reply-1' })).state, 'queued');
    assert.equal(v.bets(), 2);
    // It says refused, but the transaction it was handed ran.
    v.answer = async (run) => { await run(); return [409, { error: 'conflict' }]; };
    await assert.rejects(session.bet({ side: 'up', usd: 3, requestId: 'refused-0002' }), /refused this before it ran/);
    v.answer = null;
    const r = await session.bet({ side: 'up', usd: 3, requestId: 'refused-0002' });
    assert.equal(v.bets(), 3);
    assert.equal((await session.bet({ side: 'up', usd: 3, requestId: 'refused-0002' })).digest, r.digest);
  } finally { v.close(); }
});
