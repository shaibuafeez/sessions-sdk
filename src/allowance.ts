/** Sui's native allowances (`0x2::allowance`), with nothing Yosuku-specific in it.
 *
 *  An allowance lets one address (the spender) draw from another's address balance (the funder), up to a cap, a
 *  rate limit and an expiry the funder signs once. Bound to an app type, it can be spent only through that app's
 *  Move module, so the spender can do what the module allows and nothing else. The funder can revoke at any time.
 *
 *  Use these with your own Move app. `@yosuku/sessions` itself is one such app (see `Session`). */
import type { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction, type TransactionArgument, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { WEEK_MS } from './constants.js';

const flat = (j: any): any => j && typeof j === 'object' && 'fields' in j ? flat(j.fields) : j;
const opt = (v: any): any => v?.vec ? v.vec[0] : Array.isArray(v) ? v[0] : v;
const balanceOf = (coinType: string) => `0x2::balance::Balance<${coinType}>`;

export interface ProposeOptions {
  coinType: string;
  /** Your app's type, e.g. `0xabc::my_app::MyApp`. Only that module can issue and spend the allowance. */
  app: string;
  /** A label unique to the funder. Your module should check it, so one allowance cannot serve two plans. */
  name: string;
  spender: string;
  /** Most that can be drawn per window, in the coin's smallest unit. */
  perWindow: bigint;
  /** Window length in ms. Default one week. */
  windowMs?: number;
  /** Most that can ever be drawn. */
  lifetimeCap: bigint;
  expiresMs: number;
}

/** The funder's proposal. It does nothing until your module issues it with its own permit, in the same transaction:
 *  `allowance::issue<Balance<C>, App>(proposal, allowance::settings_permit(internal::permit<App>()), ctx)`. */
export function proposeForApp(tx: Transaction, o: ProposeOptions): TransactionArgument {
  const rate = tx.moveCall({ target: '0x2::allowance::periodic_rate_limit', arguments: [tx.pure.u64(o.windowMs ?? WEEK_MS), tx.pure.u256(o.perWindow)] });
  const rateOption = tx.moveCall({ target: '0x1::option::some', typeArguments: ['0x2::allowance::RateLimit'], arguments: [rate] });
  return tx.moveCall({
    target: '0x2::allowance::propose_for_app', typeArguments: [balanceOf(o.coinType), o.app],
    arguments: [tx.pure.string(o.name), tx.pure.address(o.spender), tx.pure.option('u256', o.lifetimeCap), tx.pure.option('u64', null), tx.pure.option('u64', o.expiresMs), rateOption],
  });
}

/** Allowances spend the funder's ADDRESS balance, not coin objects. This moves the given coins into it, or only
 *  `amount` of them (the rest stays a coin). The money stays at the same address; only its form changes. Never pass
 *  SUI coins that pay the transaction's gas. */
export function coinsToAddressBalance(tx: Transaction, owner: string, coinType: string, coinIds: string[], amount?: bigint) {
  if (!coinIds.length) return;
  if (amount !== undefined && amount <= 0n) return;
  const [first, ...rest] = coinIds.map((id) => tx.object(id));
  if (rest.length) tx.mergeCoins(first, rest);
  const moving = amount === undefined ? first : tx.splitCoins(first, [amount])[0];
  tx.moveCall({ target: '0x2::coin::send_funds', typeArguments: [coinType], arguments: [moving, tx.pure.address(owner)] });
}

/** The spender's draw, to pass to your module's spend function alongside the allowance object. */
export function allowanceWithdrawal(tx: Transaction, o: { allowanceId: string; funder: string; amount: bigint; coinType: string }): TransactionObjectArgument {
  return tx.withdrawal({ from: 'allowance', allowance: o.allowanceId, funder: o.funder, amount: o.amount, type: o.coinType }) as TransactionObjectArgument;
}

/** The funder ends an allowance. Nothing can be drawn from it afterwards. */
export function revokeAllowance(tx: Transaction, o: { capId: string; allowanceId: string; coinType: string }) {
  tx.moveCall({ target: '0x2::allowance::revoke', typeArguments: [balanceOf(o.coinType)], arguments: [tx.object(o.capId), tx.object(o.allowanceId)] });
}

export interface AllowanceInfo {
  id: string; capId: string; name: string; funder: string; spender: string | null; app: string | null;
  lifetimeCap: bigint | null; expiresMs: number | null;
}

/** Every allowance a funder has open on one coin, read from the caps in their wallet: the caps a page at a time, then
 *  the allowances themselves in batches of 50. A revoked allowance no longer exists and is left out. */
export async function listAllowances(client: SuiGrpcClient, funder: string, coinType: string): Promise<AllowanceInfo[]> {
  const caps: { capId: string; id: string }[] = [];
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    if (page >= 2000) throw new Error('Too many allowances to read safely.');
    const r: Awaited<ReturnType<typeof client.listOwnedObjects<{ json: true }>>> = await client.listOwnedObjects({ owner: funder, type: `0x2::allowance::AllowanceCap<${balanceOf(coinType)}>`, include: { json: true }, ...(cursor ? { cursor } : {}) });
    for (const cap of r.objects) {
      const id = String(flat(cap.json)?.allowance ?? '');
      if (id) caps.push({ capId: cap.objectId, id });
    }
    if (!r.hasNextPage) break;
    if (!r.cursor || r.cursor === cursor) throw new Error('Could not finish reading the allowances.');
    cursor = r.cursor;
  }
  if (!caps.length) return [];
  const { objects } = await client.getObjects({ objectIds: caps.map((c) => c.id), include: { json: true } });
  const out: AllowanceInfo[] = [];
  caps.forEach(({ capId, id }, i) => {
    const a = objects[i];
    const s = a && !(a instanceof Error) ? flat(flat(a.json)?.settings) : null;
    if (!s) return;
    const spender = opt(s.spender), app = opt(s.app), cap_ = opt(s.lifetime_cap), exp = opt(s.expiration_timestamp_ms);
    out.push({
      id, capId, name: String(s.name), funder: normalizeSuiAddress(String(s.funder)),
      spender: spender ? normalizeSuiAddress(String(spender)) : null,
      app: app ? `0x${String(app?.name ?? app).replace(/^0x/, '')}` : null,
      lifetimeCap: cap_ != null ? BigInt(cap_) : null, expiresMs: exp != null ? Number(exp) : null,
    });
  });
  return out;
}

/** True when two type names are the same type, whatever their 0x or zero padding. */
export function sameType(a: string, b: string): boolean {
  const norm = (t: string) => { const [addr, ...rest] = t.split('::'); return [normalizeSuiAddress(addr), ...rest].join('::'); };
  try { return norm(a) === norm(b); } catch { return false; }
}
