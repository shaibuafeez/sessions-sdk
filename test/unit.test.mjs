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
