/** The owner's side: what their wallet signs. Use these when your app has its own wallet connection. If it does
 *  not (a Telegram bot, a robot, a CLI), send the person `session.approvalLink()` instead. */
import { Transaction } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { coinsToAddressBalance, listAllowances, proposeForApp, revokeAllowance, sameType } from './allowance.js';
import { ACCOUNT_REGISTRY, HOUSE_BUILDER, MAX_DAYS, MIN_PER_BET_USD, SESSION_APP, SESSION_PACKAGE, SESSION_REGISTRY, USDC, WEEK_MS } from './constants.js';
import { flat, micro, type Endpoints } from './chain.js';

const fn = (name: string) => `${SESSION_PACKAGE}::prediction_agent::${name}`;

export interface Limits { perBet: number; perWeek: number; days: number }

export function checkLimits({ perBet, perWeek, days }: Limits) {
  micro(perBet); micro(perWeek);
  if (perBet < MIN_PER_BET_USD || perWeek < perBet || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new Error(`Use at least $${MIN_PER_BET_USD.toFixed(2)} a bet, a weekly limit no smaller than that, and 1 to ${MAX_DAYS} days.`);
  }
}

export interface SessionInfo {
  /** The plan object: the session's limits on chain. */
  id: string; wrapper: string; owner: string; agent: string;
  perBet: number; perWeek: number; leftThisWeek: number; expiresMs: number; paused: boolean; bets: number; totalSpent: number;
  /** Null once the owner has revoked. */
  allowance: { id: string; capId: string } | null;
  name: string;
  state: 'on' | 'paused' | 'expired' | 'revoked';
}

/** One signature: move the wallet's USDC coins into its address balance (same wallet, different form), propose the
 *  allowance, and create the session bound to it. Nothing is deposited and the session key is sent nothing. */
export async function approvalTx(e: Endpoints, o: Limits & { owner: string; agent: string; label?: string }): Promise<Transaction> {
  checkLimits(o);
  if (normalizeSuiAddress(o.owner) === normalizeSuiAddress(o.agent)) throw new Error('The session key must be a different address from the wallet.');
  const tx = new Transaction(); tx.setSender(o.owner);
  // The contract measures 30 days on the chain's clock, which runs a little behind; stay ten minutes inside it.
  const expires = Date.now() + Math.min(o.days * 86_400_000, MAX_DAYS * 86_400_000 - 600_000);
  const ids: string[] = []; let cursor: string | null = null;
  for (;;) {
    const r = await e.client.listCoins({ owner: o.owner, coinType: USDC, ...(cursor ? { cursor } : {}) });
    ids.push(...r.objects.map((c) => c.objectId));
    if (ids.length > 100) throw new Error('This wallet holds too many separate USDC coins. Merge them first; nothing was submitted.');
    if (!r.hasNextPage) break;
    if (!r.cursor) throw new Error('Could not finish reading the wallet. Try again.');
    cursor = r.cursor;
  }
  coinsToAddressBalance(tx, o.owner, USDC, ids);
  const tag = (o.label ?? '').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 32);
  const name = `Yosuku session${tag ? ` | ${tag}` : ''} | ${crypto.randomUUID()}`;
  const proposal = proposeForApp(tx, { coinType: USDC, app: SESSION_APP, name, spender: o.agent, perWindow: micro(o.perWeek), lifetimeCap: micro(o.perWeek) * BigInt(Math.ceil(o.days / 7)), expiresMs: expires });
  const plan = tx.moveCall({ target: fn('create_approved'), arguments: [tx.object(SESSION_REGISTRY), tx.object(ACCOUNT_REGISTRY), tx.object(HOUSE_BUILDER), tx.pure.address(o.agent), tx.pure.u64(micro(o.perBet)), tx.pure.u64(micro(o.perWeek)), tx.pure.u64(expires), proposal, tx.object.clock()] });
  tx.moveCall({ target: fn('share'), arguments: [plan] });
  return tx;
}

/** Every session a wallet has approved, newest first; pass `agent` for one key's. Read from the chain. */
export async function readSessions(e: Endpoints, owner: string, agent?: string): Promise<SessionInfo[]> {
  const tx = new Transaction(); tx.setSender(owner);
  tx.moveCall({ target: fn('plans_of'), arguments: [tx.object(SESSION_REGISTRY), tx.pure.address(owner)] });
  const r = await e.client.simulateTransaction({ transaction: tx, include: { commandResults: true } });
  const raw = r.commandResults?.[0]?.returnValues?.[0]?.bcs;
  if (!raw) throw new Error('Sui did not return this wallet\'s sessions.');
  const ids = bcs.vector(bcs.Address).parse(raw);
  if (!ids.length) return [];
  const [plans, allowances] = await Promise.all([
    Promise.all(ids.map(async (id) => ({ id, json: flat((await e.client.getObject({ objectId: id, include: { json: true } })).object.json) }))),
    listAllowances(e.client, owner, USDC),
  ]);
  const now = Date.now();
  return plans.flatMap(({ id, json: j }): SessionInfo[] => {
    const p = flat(j.policy);
    if (normalizeSuiAddress(p.owner) !== normalizeSuiAddress(owner) || (agent && normalizeSuiAddress(p.agent) !== normalizeSuiAddress(agent))) return [];
    const a = allowances.find((x) => x.app && sameType(x.app, SESSION_APP) && x.name === String(j.allowance_name) && x.spender === normalizeSuiAddress(String(p.agent)));
    const expired = now >= Number(p.expires_ms);
    const week = Math.floor((now - Number(p.starts_ms)) / WEEK_MS);
    const left = p.paused || expired || !a ? 0 : week > Number(p.week) ? Number(p.max_week) : Number(p.max_week) - Number(p.spent);
    return [{
      id, wrapper: String(j.wrapper), owner: normalizeSuiAddress(owner), agent: normalizeSuiAddress(String(p.agent)),
      perBet: Number(p.max_bet) / 1e6, perWeek: Number(p.max_week) / 1e6, leftThisWeek: left / 1e6, expiresMs: Number(p.expires_ms),
      paused: Boolean(p.paused), bets: Number(p.bets), totalSpent: Number(p.total_spent) / 1e6,
      allowance: a ? { id: a.id, capId: a.capId } : null, name: String(j.allowance_name),
      state: !a ? 'revoked' : expired ? 'expired' : p.paused ? 'paused' : 'on',
    }];
  }).reverse();
}

/** Pause, resume or end a session, or bring home anything its account holds. Only `revoke` cannot be undone. */
export function manageTx(s: SessionInfo, action: 'pause' | 'resume' | 'revoke' | 'return'): Transaction {
  if (!s || typeof s.id !== 'string' || typeof s.owner !== 'string') throw new Error('No session to manage: pass one from readSessions().');
  if (action !== 'pause' && action !== 'resume' && action !== 'revoke' && action !== 'return') throw new Error("action is 'pause', 'resume', 'revoke' or 'return'. Nothing was built.");
  const tx = new Transaction(); tx.setSender(s.owner);
  if (action === 'return') tx.moveCall({ target: fn('return_funds'), arguments: [tx.object(s.id), tx.object(s.wrapper), tx.object('0xacc'), tx.object.clock()] });
  else if (action === 'resume') tx.moveCall({ target: fn('resume'), arguments: [tx.object(s.id), tx.object.clock()] });
  else {
    tx.moveCall({ target: fn('pause'), arguments: [tx.object(s.id)] });
    if (action === 'revoke' && s.allowance) revokeAllowance(tx, { capId: s.allowance.capId, allowanceId: s.allowance.id, coinType: USDC });
  }
  return tx;
}
