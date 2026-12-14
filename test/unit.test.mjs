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

test('act needs the owner and a well-formed request id; a recorded request id never acts twice', async () => {
  const { defineApp, newSessionKey } = await import('../dist/index.js');
  const { normalizeSuiAddress } = await import('@mysten/sui/utils');
  const P = '0x' + '1'.repeat(64), R = '0x' + '2'.repeat(64);
  const store = memoryStore();
  const app = defineApp({ package: P, module: 'subscription', coinType: '0x2::sui::SUI', sessions: { package: P, registry: R } }, { grpcUrl: 'http://127.0.0.1:9', graphqlUrl: 'http://127.0.0.1:9/none', store });
  const { key } = newSessionKey();
  await assert.rejects(app.act({ signer: key, fn: 'charge', amount: 1n }), /Pass owner/);
  await assert.rejects(app.act({ signer: key, owner: 'nope', fn: 'charge', amount: 1n }), /Pass owner/);
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 1n, requestId: 'short' }), /requestId/);
  const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const type = `${normalizeSuiAddress(P)}::subscription::Subscription`;
  const id = 'charge-0001';
  const k = `act/${await sha(`${type}:${normalizeSuiAddress(B)}:${key.toSuiAddress()}:${id}`)}`;
  const print = await sha(JSON.stringify(['charge', '5']));
  await store.put(k, { state: 'confirmed', digest: 'D1', print });
  // Same request: the recorded digest comes back and nothing is sent (the endpoints here do not exist).
  assert.equal(await app.act({ signer: key, owner: B, fn: 'charge', amount: 5n, requestId: id }), 'D1');
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 6n, requestId: id }), /different action/);
  await store.put(k, { state: 'pending', digest: 'D2', print });
  await assert.rejects(app.act({ signer: key, owner: B, fn: 'charge', amount: 5n, requestId: id }), /pending or uncertain \(D2\)/);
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
  // SUI that would leave nothing for gas: nothing moves, and the session opens unfunded.
  assert.deepEqual(kinds(await make('0x2::sui::SUI', wallet(0, 50_000_000)).openTx(base)).slice(0, 1), ['allowance::periodic_rate_limit']);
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
