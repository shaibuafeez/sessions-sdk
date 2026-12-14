// Mainnet as it is today. Nothing is signed for a real transaction and nothing is submitted: transactions are
// simulated, and the gas station is only asked for a dry run. No addresses are printed.
//   npm run test:live
import test from 'node:test';
import assert from 'node:assert/strict';
import { Transaction } from '@mysten/sui/transactions';
import { NotOpen, Session, approvalTx, constants, createdEvents, endpoints, fetchQuote, checkQuote, pinGas, readSessions, sponsorDryRun, station, manageTx, currentVenue } from '../dist/predict.js';
import { listAllowances } from '../dist/allowance.js';

const live = process.env.LIVE === '1';
const net = endpoints();
const t = (name, fn) => test(name, { skip: !live, timeout: 180_000 }, fn);

let created = [];
t('approvals are readable from the chain', async () => {
  created = await createdEvents(net, 4);
  assert.ok(created.length > 0);
  console.log(`  ${created.length} approvals in the event window`);
});

let sessions = [];
t('sessions read back with their limits and state', async () => {
  const seen = new Set();
  for (const c of created.slice(0, 40)) {
    if (seen.has(c.owner + c.agent)) continue; seen.add(c.owner + c.agent);
    const list = await readSessions(net, c.owner, c.agent).catch(() => []);
    sessions.push(...list);
    if (sessions.length >= 12) break;
  }
  assert.ok(sessions.length > 0);
  for (const s of sessions) { assert.ok(s.perBet > 0 && s.perWeek >= s.perBet); assert.ok(['on', 'paused', 'expired', 'revoked'].includes(s.state)); }
  const by = {}; for (const s of sessions) by[s.state] = (by[s.state] ?? 0) + 1;
  console.log('  states:', JSON.stringify(by));
});

t('the approval for a brand new session key simulates as a real wallet', async () => {
  const { session } = Session.create();
  const owner = sessions[0].owner;
  const tx = await approvalTx(net, { owner, agent: session.address, perBet: 5, perWeek: 50, days: 30, label: 'sdk test' });
  const sim = await net.client.simulateTransaction({ transaction: tx, include: { effects: true, events: true } });
  const done = sim.Transaction ?? sim.FailedTransaction;
  assert.equal(done.status.success, true, JSON.stringify(done.status.error));
  assert.ok(sim.Transaction.events.some((e) => e.eventType.endsWith('::prediction_agent::Created')));
});

t('pause, resume, revoke and return build and simulate for an owner', async () => {
  const s = sessions.find((x) => x.state === 'on') ?? sessions[0];
  for (const action of s.state === 'on' ? ['pause', 'revoke', 'return'] : ['return']) {
    const sim = await net.client.simulateTransaction({ transaction: manageTx(s, action), include: { effects: true } });
    assert.equal((sim.Transaction ?? sim.FailedTransaction).status.success, true, action);
  }
});

t('a quote arrives and passes every check', async () => {
  let last;
  for (let i = 0; i < 6; i++) {
    try { const q = checkQuote(await fetchQuote(net, 'up', 3, '1m'), 'up', 3_000_000n); console.log(`  $3 up pays about $${q.payoutIfWinUsdc.toFixed(2)}`); return; }
    catch (e) { last = e; await new Promise((r) => setTimeout(r, e instanceof NotOpen ? e.opensInSeconds * 1000 + 1500 : 4000)); }
  }
  throw last;
});

t('the gas station dry-runs a sweep signed by a session key', async () => {
  const { session } = Session.create();
  const s = sessions[0];
  const tx = new Transaction(); tx.setSender(session.address);
  currentVenue(tx);
  tx.moveCall({ target: `${constants.SESSION_PACKAGE}::prediction_agent::return_funds`, arguments: [tx.object(s.id), tx.object(s.wrapper), tx.object('0xacc'), tx.object.clock()] });
  await pinGas(net, tx, await station(net), constants.SWEEP_GAS);
  const refused = await sponsorDryRun(net, await tx.build({ client: net.client }), session.signer);
  assert.equal(refused, null, String(refused));
});

t('a bet from a live, funded session simulates end to end (skips when no such session exists today)', async (ctx) => {
  let pick = null;
  for (const s of sessions.filter((x) => x.state === 'on' && x.leftThisWeek >= 3 && x.perBet >= 3)) {
    const b = (await net.client.getBalance({ owner: s.owner, coinType: constants.USDC })).balance;
    if (BigInt(b.addressBalance ?? b.balance) >= 3_000_000n) { pick = s; break; }
  }
  if (!pick) return ctx.skip('no live session with $3 in its wallet today');
  // Stand in for that session's key: same address, cannot sign. Simulation needs no signature, so the bet is built,
  // priced and simulated for real, and stops where the gas station asks for a signature.
  const fake = { toSuiAddress: () => pick.agent, signTransaction: async () => { throw new Error('test key cannot sign'); } };
  const session = new Session(fake).setOwner(pick.owner);
  // The venue sells a side only while its price is inside its band, so one side can be off sale at an open.
  let last = '';
  for (let i = 0; i < 4; i++) {
    for (const side of ['up', 'down']) {
      try { await session.bet({ side, usd: 3, requestId: `sdk-live-${Date.now()}`, dryRun: true, waitForOpen: true }); last = 'ran with a key that cannot sign'; }
      catch (e) { last = e.message; }
      if (/gas station would not pay.*test key cannot sign/.test(last)) { console.log(`  $3 ${side} from a live session passed the chain's own simulation`); return; }
      if (!/not on sale|opens in|preflight/.test(last)) assert.fail(last);
    }
  }
  assert.fail(last);
});

t('allowances list for a wallet', async () => {
  const a = await listAllowances(net.client, sessions[0].owner, constants.USDC);
  assert.ok(Array.isArray(a));
});
