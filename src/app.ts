/** Sessions for your own protocol.
 *
 *  Your Move module defines an app type and calls `yosuku_sessions::session::open` and `::spend` (see
 *  move/example). This is the client for it: the owner's one approval, the list of sessions, the arguments a
 *  session key needs to act, and pause, resume, cap and revoke. */
import type { Signer } from '@mysten/sui/cryptography';
import { Transaction, type TransactionArgument, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { fromBase64, isValidSuiAddress, normalizeSuiAddress, toBase64 } from '@mysten/sui/utils';
import { allowanceWithdrawal, coinsToAddressBalance, listAllowances, proposeForApp, revokeAllowance, sameType } from './allowance.js';
import { WEEK_MS } from './constants.js';
import { absent, catchingUp, endpoints, epochStart, flat, tip, unknownHistory, type EndpointOptions, type Endpoints, type Network } from './chain.js';
import { checkSponsor, paysFromBalance, sponsorSignature, type Sponsor } from './sponsor.js';
import { memoryStore, type Store } from './store.js';

/** Where the yosuku_sessions library is published. Filled in per network as it ships; until then pass `sessions`.
 *  `package` is the first version (types keep it); `publishedAt` the newest (calls go there), set by an upgrade. */
export const DEPLOYMENTS: Record<string, { package: string; registry: string; publishedAt?: string } | null> = { mainnet: { package: '0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e', registry: '0x0d80a707c5b0cc12f68d879c0248192f8071347b4ff75fadc05c9c5242a0e2bd', publishedAt: '0xa0bbbc406301f2a9d0dcd924cd5bd131da6c74be8b3a9be43cf1de76c9eec26d' }, testnet: null };

export interface AppConfig {
  /** Your published package. */
  package: string;
  /** Your module, e.g. 'subscription'. */
  module: string;
  /** Your app type's name in that module. Default: the module name in PascalCase ('subscription' -> 'Subscription'). */
  appType?: string;
  /** The coin your sessions spend, e.g. USDC's type. */
  coinType: string;
  /** Your open function. Default 'open'. The standard shape: (registry, proposal, max_spend, ...yours, clock). */
  openFunction?: string;
  /** Default 'mainnet'. Picks the default endpoints too (pass grpcUrl or client in the options to use others). */
  network?: Network;
  /** The yosuku_sessions library, when it is not the network's published one (a local network, your own copy).
   *  publishedAt: its newest version after an upgrade, where calls go; types keep `package`. Default: `package`. */
  sessions?: { package: string; registry: string; publishedAt?: string };
}

const pascal = (m: string) => m.split('_').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');

export interface OpenOptions {
  owner: string;
  /** The session key's address. */
  agent: string;
  /** Most a single action may spend, in the coin's smallest unit. */
  maxSpend: bigint;
  /** Most per window. */
  perWindow: bigint;
  /** Default one week. */
  windowMs?: number;
  /** When the session ends. Required: a session is never open-ended. */
  days: number;
  /** Most it can ever spend. Default: perWindow for every window until the end. */
  lifetimeCap?: bigint;
  /** Shown in wallets. A unique id is appended, so two sessions never share a name. */
  label?: string;
  /** Your open function's own arguments, between maxSpend and the clock. */
  extra?: (tx: Transaction) => TransactionArgument[];
  /** How much the owner's address balance should hold when the session opens. Allowances spend only from there, so
   *  this is what the session can spend until the owner adds more (`topUpTx`). 'window' (the default): one window's
   *  worth, perWindow. 'lifetime': all it can ever spend. Or an exact amount. */
  fund?: 'window' | 'lifetime' | bigint;
  /** Exactly which of the owner's coin objects to move into their address balance (allowances spend the address
   *  balance, not coin objects). Default: what `fund` asks for, less what the address balance already holds. For SUI
   *  the default takes it from the gas coin and keeps 0.1 SUI for gas. Pass [] to move nothing. */
  coinIds?: string[];
  /** When the wallet cannot put in what `fund` asks for. 'refuse' (the default) throws before anything is built.
   *  'fund-part' opens it with what the wallet has. `funding()` tells you the numbers first. */
  ifShort?: 'refuse' | 'fund-part';
}

/** What `openTx` (or `topUpTx`) would put in, in the coin's smallest unit. */
export interface Funding {
  /** What the owner's address balance should hold: one window's worth by default (`fund`). */
  target: bigint;
  /** Most the session can ever spend. */
  lifetimeCap: bigint;
  /** Already in the owner's address balance, where allowances spend from. */
  inAddressBalance: bigint;
  /** What it moves in from the owner's coins (for SUI, the gas coin less 0.1 SUI kept for gas). */
  moving: bigint;
  /** What would still be missing from the target. 0 when fully funded. */
  short: bigint;
  /** @deprecated 0.3.0's name for `lifetimeCap`. Kept so 0.3.0 code still reads it; `short` is now against `target`. */
  cap: bigint;
}

export interface AppSession {
  id: string; owner: string; agent: string;
  maxSpend: bigint; expiresMs: number; paused: boolean; spends: number; totalSpent: bigint;
  /** Null once the owner has revoked. */
  allowance: { id: string; capId: string } | null;
  name: string;
  state: 'on' | 'paused' | 'expired' | 'revoked';
}

export interface App {
  readonly config: AppConfig;
  readonly net: Endpoints;
  /** Owner-signed, one signature: fund the address balance, propose the allowance, open the session. */
  openTx(o: OpenOptions): Promise<Transaction>;
  /** What openTx would put in for these options, and what would be short. Show it to the owner before they sign. */
  funding(o: OpenOptions): Promise<Funding>;
  /** Owner-signed: bring their address balance up to `upTo` from their coins, so a session can spend in later
   *  windows. Refuses when it already holds that much, and when the wallet holds less unless ifShort: 'fund-part'. */
  topUpTx(o: { owner: string; upTo: bigint; ifShort?: 'refuse' | 'fund-part' }): Promise<Transaction>;
  /** A wallet's sessions with this app, newest first. Pass `agent` for one key's. */
  sessions(owner: string, agent?: string): Promise<AppSession[]>;
  /** The live session between this owner and this key, or null. */
  session(owner: string, agent: string): Promise<AppSession | null>;
  /** Who opened a session of this app for this key, read from every Session object on chain. Null if nobody.
   *  Refuses to guess between two wallets. Use it once, right after the approval, and store the answer: anyone can
   *  open a session naming any key, so a stranger can make this ambiguous later. */
  ownerOf(agent: string): Promise<string | null>;
  /** For the device being signed in (see signInRequest): wait until a wallet approves a session of this app for this
   *  key, then return the live session (its `owner` is the wallet to store). The wallet is found from the library's
   *  Opened events, then the session itself is read from chain. Pass `owner` when you already know it. Resolves null
   *  when the time runs out (default 10 minutes), or throws when Sui never answered in that time. Throws when more than one
   *  wallet approved the key: then make a new key and show a new code. */
  waitForSession(agent: string, o?: { owner?: string; timeoutMs?: number; everyMs?: number; signal?: AbortSignal }): Promise<AppSession | null>;
  /** For the session key's transaction: the three arguments every spend function takes, in order
   *  (session, allowance, withdrawal). Add your own and the clock, and call your module. */
  spendArgs(tx: Transaction, s: AppSession, amount: bigint): [TransactionObjectArgument, TransactionObjectArgument, TransactionObjectArgument];
  /** Add one action of your module to a transaction. The standard shape of a spend function is
   *  (session, allowance, withdrawal, ...yours, clock), with the coin as its one type argument. */
  call(tx: Transaction, s: AppSession, fn: string, amount: bigint, extra?: (tx: Transaction) => TransactionArgument[]): void;
  /** The whole of a session key's turn in one line: find its live session with `owner`, build the action,
   *  simulate, sign, send. `owner` is the wallet that approved this key: store it at approval. `requestId` names
   *  this action (an order id, a message id): reuse it on a retry. The signed transaction is recorded before it is
   *  sent, so the action can never run twice (use a durable `store`). A retry of a request whose first attempt was
   *  cut off looks it up on chain, and sends the same signed bytes again if it is not there (Sui runs one
   *  transaction once). Signed requests expire after the next epoch (a day or two on mainnet): a retry after that
   *  gets a final answer, never a late charge. `extra` is called more than once and must build the same arguments
   *  every time (no clock or random values). Returns the digest. */
  act(o: { signer: Signer; owner: string; fn: string; amount: bigint; extra?: (tx: Transaction) => TransactionArgument[]; requestId: string }): Promise<string>;
  /** Owner-signed. `revoke` ends the session for good; the rest can be undone. */
  manageTx(s: AppSession, action: 'pause' | 'resume' | 'revoke' | { maxSpend: bigint }): Transaction;
  /** Simulate with every check on, then sign and send. The signer pays its own gas unless the transaction already
   *  names a sponsor. Returns the digest. */
  execute(tx: Transaction, signer: Signer): Promise<string>;
}

export interface AppOptions extends EndpointOptions {
  /** Where `act` records request ids. Default forgets on exit: pass a durable one in a bot (`fileStore` from
   *  `@yosuku/sessions/node`, or your database). */
  store?: Store;
  /** Pays the gas for every `act()`, from its own SUI, so session keys hold none (see `gasSponsor`). Without it each
   *  key pays its own. `execute()` and the owner's transactions are never sponsored. With one, `extra` must not spend
   *  SUI from `tx.gas`: that is the sponsor's. */
  sponsor?: Sponsor;
}

const text = new TextEncoder();
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const SUI_GAS_KEPT = 100_000_000n;

/** Amounts are bigints in the coin's smallest unit. A plain number would lose digits past 2^53, so it is refused. */
function big(name: string, v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  const hint = typeof v === 'number' && Number.isSafeInteger(v) ? ` You passed the number ${v}: write ${v}n, or BigInt(${v}).` : '';
  throw new Error(`${name} must be a bigint in the coin's smallest unit, like 10_000_000n.${hint} Nothing was built.`);
}

/** One charge at a time per session key, in this process. A key usually pays gas with its own coins, and two
 *  transactions built at the same moment would name the same coin: Sui would take at most one, and the coin could
 *  stay locked until the epoch ends. Several processes must not share a key (or the key keeps its SUI in its
 *  address balance, which no transaction locks). */
const keyLocks = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, f: () => Promise<T>): Promise<T> {
  const next = (keyLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(f);
  const tail = next.catch(() => {});
  keyLocks.set(key, tail);
  void tail.then(() => { if (keyLocks.get(key) === tail) keyLocks.delete(key); });
  return next;
}

/** What each of the library's own refusals means (yosuku_sessions::session aborts), and Sui's allowance ones. */
const SESSION_ABORTS: Record<string, string> = {
  1: 'only the owner can do this', 2: 'the signer is not this session\'s key', 3: 'the session is paused',
  4: 'the amount is over the session\'s per-spend cap', 5: 'the withdrawal is from another allowance',
  6: 'the allowance has no end date, or it has passed', 7: 'the allowance has no rate limit', 8: 'the session key is not allowed (none, the owner, or 0x0)',
  9: 'a zero amount or a zero cap', 10: 'that allowance name is already used', 11: 'the session spends another coin',
  12: 'this version of the sessions library is retired; update @yosuku/sessions',
};
const ALLOWANCE_ABORTS: Record<string, string> = {
  EExceedsRateLimit: 'over this window\'s limit; it reopens when the window ends', EExceedsLifetimeCap: 'over the session\'s lifetime cap',
  EExpired: 'the session has ended', ENotSpender: 'the signer is not this allowance\'s spender', EWrongApp: 'the allowance belongs to another app',
  EWrongAllowance: 'the withdrawal is for another allowance', ENotStarted: 'the allowance has not started yet',
};
/** The chain's reason, in words, when it has a name for it. */
export function why(error: any): string {
  const raw = String(error?.message ?? (typeof error === 'string' ? error : JSON.stringify(error)) ?? 'unknown').replace(/^Transaction resolution failed: /, '');
  const a = error?.MoveAbort;
  if (!a && /not the spender/.test(raw)) return `the signer is not this allowance's spender (${raw.replace(/^.*?(Transaction sender is not the spender)/, '$1').slice(0, 120)})`;
  if (!a && /Insufficient address balance/.test(raw)) return `the address balance holds less than this needs (${(/requires (\d+) but only (\d+)/.exec(raw) ?? []).slice(1).join(' needed, ') || 'short'}${/requires \d+ but only \d+/.test(raw) ? ' there' : ''}). The owner tops it up with topUpTx; whoever pays gas from an address balance (the key, or the app's sponsor) needs SUI there`;
  if (!a) return raw.slice(0, 300);
  // The words, then the chain's own code, so code that matched 0.5.0's raw "abort code: 3," still matches.
  const mod = a.location?.module, fun = a.location?.functionName, code = String(a.abortCode ?? ''), name = a.cleverError?.constantName;
  const where = `abort code: ${code}, in ${mod}::${fun}`;
  if (mod === 'session' && SESSION_ABORTS[code]) return `${SESSION_ABORTS[code]} (${where})`;
  if (mod === 'allowance' && name) return `${ALLOWANCE_ABORTS[name] ?? name} (sui::allowance::${name}, ${where})`;
  return raw.slice(0, 300);
}
/** Stopped before anything was signed. `act` then forgets the session it remembered and reads it again once. */
class Unsigned extends Error { readonly unsigned = true; }
/** Refused by the chain's own checks, before anything was signed. */
class Refused extends Unsigned { readonly refused = true; }
const refusedBy = (error: any) => new Refused(`Refused by the chain's own simulation; nothing was signed: ${why(error)}`);

/** What makes two actions the same: the function, the amount and your extra arguments, as they land in a
 *  transaction. Without extras it is the fingerprint 0.2.0 used, so records written then still match. */
export async function fingerprint(fn: string, amount: bigint, extra?: (tx: Transaction) => TransactionArgument[]): Promise<string> {
  if (!extra) return sha(JSON.stringify([fn, amount.toString()]));
  const once = () => {
    const t = new Transaction();
    // A stand-in call resolves every kind of argument (inputs, results, coin intents) into the transaction's data.
    t.moveCall({ target: '0x0::fingerprint::of', arguments: extra(t) });
    const { inputs, commands } = t.getData();
    return JSON.stringify([fn, amount.toString(), inputs, commands], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  };
  const first = once();
  // A pause between the two builds, so an extra that reads a millisecond clock builds differently and is caught.
  await new Promise((r) => setTimeout(r, 3));
  if (once() !== first) throw new Error('extra built different arguments on a second call. It must build the same ones every time (no clock or random values), or a retry could not match the first try. Nothing was sent.');
  return sha(first);
}

/** The wallets that opened a session of `app` for `agent`, from Opened events (newest first, as GraphQL returns them).
 *  Exported for tests; apps use waitForSession. */
export function ownersFromOpened(nodes: unknown, agent: string, app: string): string[] {
  if (!Array.isArray(nodes)) return [];
  const me = normalizeSuiAddress(agent);
  const owners = new Set<string>();
  for (const n of nodes) {
    const j = (n as any)?.contents?.json;
    if (!j || typeof j.agent !== 'string' || typeof j.owner !== 'string' || typeof j.app !== 'string') continue;
    if (!isValidSuiAddress(j.agent) || !isValidSuiAddress(j.owner)) continue;
    if (normalizeSuiAddress(j.agent) !== me || !sameType(j.app, app)) continue;
    owners.add(normalizeSuiAddress(j.owner));
  }
  return [...owners];
}

/** Who opened a session of `app` for `agent` recently: the last 50 sessions opened with this library, any app. */
export async function openedBy(graphqlUrl: string, sessionsPackage: string, app: string, agent: string): Promise<string[]> {
  const query = 'query ($type: String!) { events(last: 50, filter: { type: $type }) { nodes { contents { json } } } }';
  const r = await fetch(graphqlUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { type: `${normalizeSuiAddress(sessionsPackage)}::session::Opened` } }), signal: AbortSignal.timeout(15_000) });
  const nodes = (await r.json().catch(() => null) as any)?.data?.events?.nodes;
  if (!r.ok || !Array.isArray(nodes)) throw new Error('Could not read new sessions from Sui.');
  return ownersFromOpened(nodes, agent, app);
}

export function defineApp(config: AppConfig, options: AppOptions = {}): App {
  const network = config.network ?? 'mainnet';
  const sessionsAt = config.sessions ?? DEPLOYMENTS[network];
  if (!sessionsAt) throw new Error(`The sessions library has no published address on ${network} yet. Pass sessions: { package, registry }.`);
  for (const [k, v] of Object.entries({ package: config.package, 'sessions.package': sessionsAt.package, 'sessions.registry': sessionsAt.registry, 'sessions.publishedAt': sessionsAt.publishedAt ?? sessionsAt.package })) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error(`${k} is not a Sui id.`);
  }
  if (!/^[a-z][a-z0-9_]*$/.test(config.module)) throw new Error('module must be a Move module name, like subscription.');
  if (config.appType !== undefined && !/^[A-Z][A-Za-z0-9_]*$/.test(config.appType)) throw new Error('appType must be a Move struct name, like Subscription.');
  const fnName = /^[a-z][a-z0-9_]*$/;
  if (!fnName.test(config.openFunction ?? 'open')) throw new Error('openFunction must be a Move function name.');
  const net = endpoints(options, network);
  const store = options.store ?? memoryStore();
  const sponsor = options.sponsor && checkSponsor(options.sponsor);
  const sessionsPackage = normalizeSuiAddress(sessionsAt.package);
  // Calls run the newest version, so its version checks apply; types are named by the first version, as Sui keeps them.
  const lib = (name: string) => `${normalizeSuiAddress(sessionsAt.publishedAt ?? sessionsAt.package)}::session::${name}`;
  const mine = (name: string) => `${config.package}::${config.module}::${name}`;
  const { coinType } = config;
  const app = `${normalizeSuiAddress(config.package)}::${config.module}::${config.appType ?? pascal(config.module)}`;
  const registry = sessionsAt.registry;

  type Ref = { objectId: string; version: string; digest: string };
  type Plan = Funding & { coins: string[] | { gas: Ref[] }; whole: boolean };
  /** Plan to move into the owner's address balance only what the session can ever spend, less what is already
   *  there. The rest of their coins stay as they are. */
  async function plan(owner: string, target: bigint, lifetimeCap: bigint): Promise<Plan> {
    const { balance } = await net.client.getBalance({ owner, coinType });
    const inAddressBalance = BigInt(balance.addressBalance ?? 0);
    const need = target - inAddressBalance;
    const done = (moving: bigint, coins: Plan['coins'], whole = false): Plan => ({ target, lifetimeCap, cap: lifetimeCap, inAddressBalance, moving, short: need > moving ? need - moving : 0n, coins, whole });
    if (need <= 0n) return done(0n, []);
    const coins: { ref: Ref; balance: bigint }[] = []; let cursor: string | null = null;
    for (;;) {
      const r = await net.client.listCoins({ owner, coinType, ...(cursor ? { cursor } : {}) });
      coins.push(...r.objects.map((c) => ({ ref: { objectId: c.objectId, version: String(c.version), digest: c.digest }, balance: BigInt(c.balance) })));
      // SUI pays this transaction's gas too, and a wallet collects small SUI coins; any other coin stays at 100 as before.
      if (coins.length > (sameType(coinType, '0x2::sui::SUI') ? 1000 : 100)) throw new Error('This wallet holds too many separate coins of this type. Merge them first.');
      if (!r.hasNextPage) break;
      if (!r.cursor) throw new Error('Could not finish reading the wallet. Try again.');
      cursor = r.cursor;
    }
    // Largest first, and only as many coins as the amount needs.
    coins.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
    if (sameType(coinType, '0x2::sui::SUI')) {
      // SUI coins also pay this transaction's gas. They are named as its gas payment, and the amount is split from
      // them, keeping 0.1 SUI for gas. Left to choose, the Sui SDK pays gas partly from the address balance once it
      // holds any SUI, and then every coin of the wallet ends up in the address balance.
      const gas: Ref[] = []; let total = 0n;
      for (const c of coins) { if (total >= need + SUI_GAS_KEPT || gas.length >= 255) break; gas.push(c.ref); total += c.balance; }
      const spare = total - SUI_GAS_KEPT;
      return done(spare <= 0n ? 0n : need < spare ? need : spare, { gas });
    }
    const used: string[] = []; let total = 0n;
    for (const c of coins) { if (total >= need) break; used.push(c.ref.objectId); total += c.balance; }
    // Every coin picked goes in whole unless they hold more than the session needs.
    return done(total > need ? need : total, used, total <= need);
  }

  function limits(o: OpenOptions) {
    big('maxSpend', o.maxSpend); big('perWindow', o.perWindow);
    if (o.lifetimeCap !== undefined) big('lifetimeCap', o.lifetimeCap);
    if (o.fund !== undefined && typeof o.fund !== 'string') big('fund', o.fund);
    if (typeof o.owner !== 'string' || typeof o.agent !== 'string' || !isValidSuiAddress(o.owner) || !isValidSuiAddress(o.agent)) throw new Error('Use complete Sui addresses.');
    if (normalizeSuiAddress(o.owner) === normalizeSuiAddress(o.agent)) throw new Error('The session key must be a different address from the wallet.');
    if (o.maxSpend <= 0n || o.perWindow < o.maxSpend) throw new Error('maxSpend must be positive and no larger than perWindow.');
    if (!(o.days > 0) || o.days > 3650) throw new Error('days must be more than 0 and at most 3650.');
    const windowMs = o.windowMs ?? WEEK_MS;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error('windowMs must be a whole number of milliseconds above 0.');
    const windows = BigInt(Math.max(1, Math.ceil((o.days * 86_400_000) / windowMs)));
    const lifetimeCap = o.lifetimeCap ?? o.perWindow * windows;
    if (lifetimeCap < o.maxSpend) throw new Error('lifetimeCap must be at least maxSpend.');
    checkIfShort(o.ifShort);
    const fund = o.fund ?? 'window';
    const target = fund === 'window' ? (o.perWindow < lifetimeCap ? o.perWindow : lifetimeCap) : fund === 'lifetime' ? lifetimeCap : fund;
    if (typeof target !== 'bigint' || target <= 0n || target > lifetimeCap) throw new Error("fund is 'window', 'lifetime', or an amount above 0 and at most the lifetime cap.");
    return { windowMs, lifetimeCap, target };
  }
  function checkIfShort(v: unknown) {
    if (v !== undefined && v !== 'refuse' && v !== 'fund-part') throw new Error("ifShort is 'refuse' or 'fund-part'.");
  }
  /** Add the moves a plan needs, or refuse when it is short and the app did not ask for part. */
  function putIn(tx: Transaction, owner: string, f: Plan, ifShort: 'refuse' | 'fund-part' | undefined) {
    const sui = !Array.isArray(f.coins);
    if (f.short > 0n && (ifShort ?? 'refuse') === 'refuse') {
      const kept = sui ? ', keeping 0.1 SUI for gas' : '';
      throw new Error(`This needs ${f.target} in the address balance, but the wallet can put in ${f.inAddressBalance + f.moving}${kept} (smallest units). Add funds, ask for less (fund, perWindow), or pass ifShort: 'fund-part' to go ahead with what is there. Nothing was built.`);
    }
    if (!Array.isArray(f.coins)) {
      if (f.coins.gas.length) tx.setGasPayment(f.coins.gas);
      if (f.moving > 0n) {
        const [part] = tx.splitCoins(tx.gas, [f.moving]);
        tx.moveCall({ target: '0x2::coin::send_funds', typeArguments: [coinType], arguments: [part, tx.pure.address(owner)] });
      }
    } else if (f.moving > 0n) {
      coinsToAddressBalance(tx, owner, coinType, f.coins, f.whole ? undefined : f.moving);
    }
  }

  async function funding(o: OpenOptions): Promise<Funding> {
    const { lifetimeCap, target } = limits(o);
    const { inAddressBalance, moving, short } = await plan(o.owner, target, lifetimeCap);
    return { target, lifetimeCap, inAddressBalance, moving, short, cap: lifetimeCap };
  }

  async function topUpTx(o: { owner: string; upTo: bigint; ifShort?: 'refuse' | 'fund-part' }): Promise<Transaction> {
    if (typeof o.owner !== 'string' || !isValidSuiAddress(o.owner)) throw new Error('Use a complete Sui address.');
    if (big('upTo', o.upTo) <= 0n) throw new Error('upTo is an amount above 0, in the coin\'s smallest unit.');
    checkIfShort(o.ifShort);
    const f = await plan(o.owner, o.upTo, o.upTo);
    if (f.inAddressBalance >= o.upTo) throw new Error(`The address balance already holds ${f.inAddressBalance}. Nothing to sign.`);
    if (f.moving === 0n) throw new Error('The wallet has none of this coin to put in. Nothing was built.');
    const tx = new Transaction(); tx.setSender(o.owner);
    putIn(tx, o.owner, f, o.ifShort);
    return tx;
  }

  async function openTx(o: OpenOptions): Promise<Transaction> {
    const { windowMs, lifetimeCap, target } = limits(o);
    const tx = new Transaction(); tx.setSender(o.owner);
    if (o.coinIds) coinsToAddressBalance(tx, o.owner, coinType, o.coinIds);
    else putIn(tx, o.owner, await plan(o.owner, target, lifetimeCap), o.ifShort);
    const tag = (o.label ?? 'Session').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 40) || 'Session';
    const name = `${tag} | ${crypto.randomUUID()}`;
    const expiresMs = Date.now() + Math.round(o.days * 86_400_000);
    const proposal = proposeForApp(tx, { coinType, app, name, spender: o.agent, perWindow: o.perWindow, windowMs, lifetimeCap, expiresMs });
    tx.moveCall({ target: mine(config.openFunction ?? 'open'), typeArguments: [coinType], arguments: [tx.object(registry), proposal, tx.pure.u64(o.maxSpend), ...(o.extra?.(tx) ?? []), tx.object.clock()] });
    return tx;
  }

  async function sessions(owner: string, agent?: string): Promise<AppSession[]> {
    const tx = new Transaction(); tx.setSender(owner);
    tx.moveCall({ target: lib('sessions_of'), arguments: [tx.object(registry), tx.pure.address(owner)] });
    const r = await net.client.simulateTransaction({ transaction: tx, include: { commandResults: true } });
    const raw = r.commandResults?.[0]?.returnValues?.[0]?.bcs;
    if (!raw) throw new Error('Sui did not return this wallet\'s sessions.');
    const ids = bcs.vector(bcs.Address).parse(raw);
    if (!ids.length) return [];
    // One batch read (50 a call), then only this app's sessions, and this key's when one is named.
    const read = (await net.client.getObjects({ objectIds: ids, include: { json: true } })).objects;
    const mine_ = read.flatMap((o, i) => {
      if (!o || o instanceof Error) throw new Error(`Could not read session ${ids[i]} from Sui. Try again.`);
      const j = flat(o.json);
      // The registry lists every app's sessions; keep this app's.
      const inner = /::session::Session<(.+)>$/.exec(String(o.type))?.[1];
      if (!inner || !sameType(inner, app)) return [];
      if (agent && normalizeSuiAddress(String(j.agent)) !== normalizeSuiAddress(agent)) return [];
      return [{ id: ids[i], j }];
    });
    if (!mine_.length) return [];
    const allowances = await listAllowances(net.client, owner, coinType);
    const now = Date.now();
    return mine_.flatMap(({ id, j }): AppSession[] => {
      const a = allowances.find((x) => x.app && sameType(x.app, app) && x.name === String(j.allowance_name) && x.spender === normalizeSuiAddress(String(j.agent)));
      const expired = now >= Number(j.expires_ms);
      return [{
        id, owner: normalizeSuiAddress(String(j.owner)), agent: normalizeSuiAddress(String(j.agent)),
        maxSpend: BigInt(j.max_spend), expiresMs: Number(j.expires_ms), paused: Boolean(j.paused), spends: Number(j.spends), totalSpent: BigInt(j.total_spent),
        allowance: a ? { id: a.id, capId: a.capId } : null, name: String(j.allowance_name),
        state: !a ? 'revoked' : expired ? 'expired' : j.paused ? 'paused' : 'on',
      }];
    }).reverse();
  }

  async function ownerOf(agent: string): Promise<string | null> {
    if (typeof agent !== 'string' || !isValidSuiAddress(agent)) throw new Error('Use a complete Sui address.');
    const me = normalizeSuiAddress(agent);
    // Objects, not events: Sui's event index keeps a rolling window, the object index keeps everything.
    const type = `${sessionsPackage}::session::Session<${app}>`;
    const owners = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 400; page++) {
      // Values go in as GraphQL variables, never into the query text.
      const query = 'query ($type: String!, $after: String) { objects(filter: { type: $type }, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { asMoveObject { contents { json } } } } }';
      const r: Response = await fetch(net.graphqlUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { type, after } }), signal: AbortSignal.timeout(15_000) });
      const objs: any = (await r.json().catch(() => null) as any)?.data?.objects;
      if (!r.ok || !objs) throw new Error('Could not read sessions from Sui. Try again in a moment, or pass the owner yourself.');
      for (const n of objs.nodes ?? []) {
        const j = n?.asMoveObject?.contents?.json;
        if (j && typeof j.agent === 'string' && normalizeSuiAddress(j.agent) === me && isValidSuiAddress(String(j.owner))) owners.add(normalizeSuiAddress(String(j.owner)));
      }
      if (owners.size > 1) throw new Error('More than one wallet opened a session for this key. Pass the owner address yourself.');
      if (!objs.pageInfo?.hasNextPage) return owners.size ? [...owners][0] : null;
      if (!objs.pageInfo.endCursor || objs.pageInfo.endCursor === after) throw new Error('Could not finish reading sessions from Sui. Try again, or pass the owner yourself.');
      after = objs.pageInfo.endCursor;
    }
    throw new Error('This app has too many sessions to search by key. Pass the owner address yourself.');
  }

  const spendArgs: App['spendArgs'] = (tx, s, amount) => {
    if (!s || typeof s.id !== 'string') throw new Error('No session: pass one from sessions() or session().');
    if (!s.allowance) throw new Error('This session was revoked.');
    if (big('amount', amount) <= 0n || amount > s.maxSpend) throw new Error(`This session can spend at most ${s.maxSpend} at a time.`);
    return [tx.object(s.id), tx.object(s.allowance.id), allowanceWithdrawal(tx, { allowanceId: s.allowance.id, funder: s.owner, amount, coinType })];
  };
  const call: App['call'] = (tx, s, fn, amount, extra) => {
    if (!fnName.test(fn)) throw new Error('fn must be a Move function name.');
    tx.moveCall({ target: mine(fn), typeArguments: [coinType], arguments: [...spendArgs(tx, s, amount), ...(extra?.(tx) ?? []), tx.object.clock()] });
  };
  const live = async (owner: string, agent: string) => (await sessions(owner, agent)).find((s) => s.state === 'on') ?? null;
  /** The live session act() last used for an owner and key. Read once: the chain checks every charge anyway, and a
   *  refusal reads it again (paused, revoked, replaced, a new cap). */
  const known = new Map<string, AppSession>();
  /** This key's requests that were recorded and sent, so the next one can finish them first (oldest first). */
  const queueKey = (agent: string) => `act-key/${normalizeSuiAddress(agent)}`;
  /** One attempt at a request. A request keeps every attempt that failed on chain, each under its own key, and the next
   *  one gets a new key (`<key>/1`, `<key>/2`). So a key only ever holds one transaction, `create` decides between two
   *  processes which one that is, and nothing late can clear the way for a second charge. */
  type Rec = { key: string; print: string };
  type Outcome = 'done' | 'failed' | 'missing';
  /** What the chain says about a digest. Any other error (the node is down) is thrown: unknown is not missing. */
  const lookup = async (digest: string): Promise<Outcome> => {
    let r;
    try { r = await net.client.getTransaction({ digest, include: { effects: true } }); }
    catch (e: any) {
      if (e?.reason === 'notFound' || /not ?found/i.test(String(e?.message ?? e))) return 'missing';
      throw new Error(`Could not ask Sui about this request (${digest}). Nothing was sent; try again.`);
    }
    if (r.$kind === 'Transaction' && r.Transaction.effects?.status.success === true) return 'done';
    // Failed only when the chain says so: a result without a status is not a failure, and must never be sent again.
    if (r.$kind === 'FailedTransaction' || r.Transaction?.effects?.status.success === false) return 'failed';
    throw new Error(`Sui found this request (${digest}) but not its result. Nothing was sent; try again.`);
  };
  /** Send signed bytes and record the result. `signatures` is the key's, then the sponsor's when one pays. Sending the
   *  same bytes twice runs them once: Sui keys a transaction by its digest. */
  const send = async (bytes: Uint8Array, signatures: string[], rec?: Rec): Promise<string> => {
    const res = await net.client.executeTransaction({ transaction: bytes, signatures, include: { effects: true } }).catch(async (e) => {
      // Signed and possibly delivered: whether it ran is unknown, so it must never be reported as failed.
      const why = String((e as Error)?.message ?? e).slice(0, 200), digest = await Transaction.from(bytes).getDigest();
      throw new Error(rec
        ? `No answer from Sui for this request (${digest}): ${why}. It is signed and recorded, so it may still run: it is sent again when you retry with the same requestId, and before this key's next request. Do not report it as failed or charge again under a new id; retry with the same requestId to get its result.`
        : `No answer from Sui for this transaction (${digest}): ${why}. It may still run. Check that digest on chain before sending anything again.`);
    });
    if (res.$kind === 'FailedTransaction') {
      // It ran and failed on chain: nothing was spent, so the same request may be tried again.
      if (rec) await store.put(rec.key, { state: 'failed', digest: res.FailedTransaction.digest, print: rec.print });
      throw new Error(`The transaction failed on chain (${res.FailedTransaction.digest}); nothing was spent.`);
    }
    if (res.$kind !== 'Transaction' || res.Transaction.effects?.status.success !== true) throw new Error('The transaction did not succeed. Check the chain before retrying.');
    if (rec) await store.put(rec.key, { state: 'confirmed', digest: res.Transaction.digest, print: rec.print });
    await net.client.waitForTransaction({ digest: res.Transaction.digest, timeout: 60_000 }).catch(() => {});
    return res.Transaction.digest;
  };
  const expired = (p: { digest: string; expires: string }) => new Error(`This request (${p.digest}) never reached Sui, and it was signed to run only until epoch ${p.expires}. It can no longer run, so nothing was spent by it. To do the action now, use a new requestId.`);
  /** A request that is already recorded. Confirmed: its digest. Cut off: look it up on chain; landed is confirmed,
   *  failed is marked so (null: nothing was spent, so a new attempt may be built), not there and still valid is sent again
   *  as the same signed bytes, and not there a full epoch after its expiry is closed for good with that answer. */
  const settle = async (p: any, rec: Rec): Promise<string | null> => {
    if (!p) throw new Error('This request is already recorded, but its record could not be read. Check the chain before retrying.');
    if (p.print !== rec.print) throw new Error('This requestId belongs to a different action. Nothing was sent.');
    if (typeof p.digest !== 'string') throw new Error('This request is already pending or uncertain. Check it on chain; do not send it again under a new id.');
    if (p.state === 'confirmed') return p.digest;
    if (p.state === 'expired') throw expired(p);
    if (p.state === 'failed') return null;
    const seen = await lookup(p.digest);
    if (seen === 'done') { await store.put(rec.key, { state: 'confirmed', digest: p.digest, print: rec.print }); return p.digest; }
    if (seen === 'failed') { await store.put(rec.key, { state: 'failed', digest: p.digest, print: rec.print }); return null; }
    // Not found. Whether it can still run is decided by one node that says, in the same reply, "not found" and how far
    // it had read (see chain.ts). Only then is anything closed or sent again.
    const node = await absent(net.client, p.digest);
    if (!node) throw catchingUp(p.digest);
    if (typeof p.expires === 'string' && node.epoch > BigInt(p.expires)) {
      const last = BigInt(p.expires);
      // Past its last epoch, so it can no longer run. Closed for good only a whole epoch later by that node's stamp,
      // and only if that node still keeps every checkpoint since it was signed.
      if (node.epoch < last + 2n) throw new Error(`This request (${p.digest}) is not on chain and was signed to run only until epoch ${last}, so it can no longer run. It is closed for good from epoch ${last + 2n} (about a day); until then it is not certain. Nothing was sent; do not send it again under a new id before then.`);
      const from = typeof p.from === 'string' ? BigInt(p.from) : (await epochStart(net.client, last - 1n))?.first ?? null;
      if (from === null || node.lowest > from) throw unknownHistory(p.digest, from, node.lowest);
      // The id stays closed, so an old retry never charges late.
      await store.put(rec.key, { state: 'expired', digest: p.digest, print: rec.print, expires: p.expires });
      throw expired(p);
    }
    if (typeof p.bytes === 'string' && typeof p.signature === 'string') {
      try { return await send(fromBase64(p.bytes), typeof p.sponsorSignature === 'string' ? [p.signature, p.sponsorSignature] : [p.signature], rec); }
      catch (e) {
        const m = String((e as Error)?.message ?? e);
        if (/failed on chain/.test(m)) return null;
        if (/^No answer from Sui/.test(m)) throw e;
        throw new Error(`This request (${p.digest}) is not on chain, and Sui would not take its signed copy again: ${m.slice(0, 200)}. If the key has sent other transactions since, it can never run. Check the chain before sending it under a new id.`);
      }
    }
    throw new Error(`This request is pending (${p.digest}) and not on chain, and its record holds no signed copy to send again. Check it on chain; do not send it again under a new id.`);
  };
  const run = async (tx: Transaction, signer: Signer, rec?: Rec): Promise<string> => {
    tx.setSenderIfNotSet(signer.toSuiAddress());
    // A recorded request is signed to expire after the next epoch, so its stored copy cannot run weeks later. The
    // checkpoint it was signed at is kept, so a late retry can check that a node still holds that much history.
    let expires: bigint | undefined, from: bigint | undefined;
    if (rec) {
      const t = await tip(net.client); expires = t.epoch + 1n; from = t.height;
      // Two requests must never be the same transaction: Sui runs one transaction once, so two charges for the same
      // amount built at the same moment would be one charge reported twice. A value made from this attempt alone is
      // added as an input, and its first four bytes are the expiry's nonce. An attempt after a failed one needs its own
      // too: gas from an address balance names no coin, so nothing else would differ and Sui would repeat the failure.
      const n = new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(`request:${rec.key}`)));
      tx.pure.vector('u8', n);
      tx.setExpiration({ ValidDuring: { minEpoch: String(t.epoch), maxEpoch: String(expires), minTimestamp: null, maxTimestamp: null, chain: t.chain, nonce: new DataView(n.buffer).getUint32(0) } });
    }
    // Only act() is sponsored. An empty gas payment means the sponsor's address balance: no coin is named, so no two
    // keys can lock one, and there is nothing to hand out between them.
    const payer = rec && sponsor;
    if (payer) {
      if (normalizeSuiAddress(payer.address) === normalizeSuiAddress(signer.toSuiAddress())) throw new Error('The sponsor must be a different address from the session key. Nothing was signed.');
      tx.setGasOwner(payer.address);
      tx.setGasPayment([]);
    }
    let bytes: Uint8Array;
    try { bytes = await tx.build({ client: net.client }); }
    catch (e: any) {
      // The chain's own checks: Move aborts, and the input checks it runs before any Move (allowance spender, funds).
      if (e?.name === 'SimulationError' || e?.executionError || /Error checking transaction input objects|Insufficient address balance/.test(String(e?.message))) throw refusedBy(e.executionError ?? e);
      throw new Unsigned(`Could not build the transaction; nothing was signed: ${String(e?.message ?? e).slice(0, 300)}`);
    }
    let sim: Awaited<ReturnType<typeof net.client.simulateTransaction>>;
    try { sim = await net.client.simulateTransaction({ transaction: bytes, checksEnabled: true, include: { effects: true } }); }
    catch (e: any) { throw new Unsigned(`Could not simulate the transaction; nothing was signed: ${String(e?.message ?? e).slice(0, 300)}`); }
    const done = sim.Transaction ?? sim.FailedTransaction;
    if (!done.status.success) throw refusedBy(done.status.error);
    // The sponsor signs first. The key's signature, last, is what makes the transaction able to run, so nothing before
    // it needs a record.
    let paid: string | undefined;
    if (payer) {
      await paysFromBalance(net.client, payer.address, bytes);
      try { paid = await sponsorSignature(payer, bytes); }
      catch (e) {
        // Another process may have signed and recorded this same attempt meanwhile. Then its answer is the answer.
        const other = await store.get(rec.key);
        const d = other === undefined ? null : await settle(other, rec);
        if (d !== null) return d;
        throw e;
      }
    }
    const { signature } = await signer.signTransaction(bytes);
    // Write the signed transaction down before sending, so a timeout, a crash or a second process can never send a
    // different one for the same request, and a retry can finish this one.
    if (rec) {
      const digest = await Transaction.from(bytes).getDigest();
      if (!await store.create(rec.key, { state: 'pending', digest, print: rec.print, bytes: toBase64(bytes), signature, ...(paid ? { sponsorSignature: paid } : {}), expires: String(expires), from: String(from), agent: signer.toSuiAddress() })) {
        const d = await settle(await store.get(rec.key), rec);
        if (d === null) throw new Error('An earlier attempt of this request failed on chain; nothing was spent. Try again.');
        return d;
      }
      const q = queueKey(signer.toSuiAddress());
      await store.put(q, [...((await store.get<string[]>(q)) ?? []).filter((k) => k !== rec.key), rec.key]);
    }
    return send(bytes, paid ? [signature, paid] : [signature], rec);
  };
  /** Could a recorded request still run, and does it name a coin of the key's that no other transaction has used
   *  since? Then a new request built now would name the same coin, and Sui could lock it until the epoch ends. */
  const holdsCoin = async (p: any): Promise<boolean> => {
    if (typeof p?.bytes !== 'string') return false;
    const t = await tip(net.client).catch(() => null);
    if (t && typeof p.expires === 'string' && t.epoch > BigInt(p.expires)) return false;
    const data = Transaction.from(fromBase64(p.bytes)).getData();
    const owned = [...(data.gasData.payment ?? []), ...data.inputs.flatMap((i: any) => (i.Object?.ImmOrOwnedObject ? [i.Object.ImmOrOwnedObject] : []))];
    if (!owned.length) return false;
    const { objects } = await net.client.getObjects({ objectIds: owned.map((o) => o.objectId) });
    return owned.some((o, i) => { const x = objects[i]; return !!x && !(x instanceof Error) && String(x.version) === String(o.version); });
  };
  /** Before a key's new request, finish its earlier ones that were cut off. Sent again first, an earlier request still
   *  runs; built after a newer one, it would lose its gas coin to it and wait a day or two to be closed. One that could
   *  not be finished and still holds the key's coin stops the new one, so the two never name the same coin. */
  const earlierFirst = async (agent: string, current: string) => {
    const q = queueKey(agent);
    const left: string[] = [];
    let stop: Error | null = null;
    for (const k of (await store.get<string[]>(q)) ?? []) {
      if (k === current) continue;
      const p = await store.get<any>(k).catch(() => null);
      if (!p || p.state !== 'pending') continue;
      try { await settle(p, { key: k, print: p.print }); continue; }
      catch (e) {
        const now = await store.get<any>(k).catch(() => p);
        if (!now || now.state !== 'pending') continue;
        left.push(k);
        if (!stop && await holdsCoin(now).catch(() => true)) stop = new Error(`This key's earlier request (${now.digest}) was cut off and could not be finished just now (${String((e as Error)?.message ?? e).slice(0, 160)}). It may still run, and it names the key's gas coin, so a new request now could lock both. Nothing was sent. Try again in a moment; that request can no longer run after epoch ${now.expires}.`);
      }
    }
    await store.put(q, left);
    if (stop) throw stop;
  };
  const execute: App['execute'] = (tx, signer) => run(tx, signer);

  const waitForSession: App['waitForSession'] = async (agent, o = {}) => {
    if (typeof agent !== 'string' || !isValidSuiAddress(agent)) throw new Error('Use the session key\'s complete Sui address.');
    if (o.owner != null && (typeof o.owner !== 'string' || !isValidSuiAddress(o.owner))) throw new Error('owner must be a complete Sui address.');
    const me = normalizeSuiAddress(agent);
    const until = Date.now() + Math.max(0, o.timeoutMs ?? 600_000);
    const every = Math.max(1000, o.everyMs ?? 3000);
    const wait = (ms: number) => new Promise<void>((resolve, reject) => {
      if (o.signal?.aborted) return reject(o.signal.reason ?? new Error('Stopped.'));
      const t = setTimeout(() => { o.signal?.removeEventListener('abort', stop); resolve(); }, ms);
      const stop = () => { clearTimeout(t); reject(o.signal?.reason ?? new Error('Stopped.')); };
      o.signal?.addEventListener('abort', stop, { once: true });
    });
    const ambiguous = () => new Error('More than one wallet approved this key. Nothing was signed in: make a new key and show a new code.');
    // A wait in which Sui never answered is not "nobody approved": say so instead of returning null.
    let answered = !!o.owner;
    for (let first = true; ; first = false) {
      if (o.signal?.aborted) throw o.signal.reason ?? new Error('Stopped.');
      let owners: string[] = o.owner ? [normalizeSuiAddress(o.owner)] : [];
      if (!o.owner) {
        owners = await openedBy(net.graphqlUrl, sessionsPackage, app, me).then((r) => { answered = true; return r; }, () => []);
        // Approved before the wait began and already out of the newest events: read every session once.
        if (!owners.length && first) {
          const found = await ownerOf(me).catch((e) => { if (/More than one wallet/.test(String(e?.message))) throw ambiguous(); return null; });
          if (found) owners = [found];
        }
      }
      if (owners.length > 1) throw ambiguous();
      if (owners.length === 1) {
        const s = await live(owners[0], me).catch(() => null);
        if (s) return s;
      }
      if (Date.now() + every > until) {
        if (!answered) throw new Error(`Could not read new sessions from Sui (${net.graphqlUrl}) while waiting. Nothing is known about this key yet: try again.`);
        return null;
      }
      await wait(every);
    }
  };

  return {
    config, net, openTx, funding, topUpTx, sessions, ownerOf, spendArgs, call, execute, waitForSession,
    session: live,
    async act({ signer, owner, fn, amount, extra, requestId }) {
      if (typeof owner !== 'string' || !isValidSuiAddress(owner)) throw new Error('Pass owner: the wallet that approved this key. Store it at approval (ownerOf finds it once). A key never guesses its owner.');
      if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new Error('Pass a requestId of 8 to 80 letters, digits, _ or -, naming this action (an order id). Reuse it on a retry.');
      if (typeof fn !== 'string' || !fnName.test(fn)) throw new Error('fn must be a Move function name.');
      if (big('amount', amount) <= 0n) throw new Error('amount must be above 0.');
      const agent = signer.toSuiAddress();
      const me = normalizeSuiAddress(owner);
      const first: Rec = { key: `act/${await sha(`${app}:${me}:${agent}:${requestId}`)}`, print: await fingerprint(fn, amount, extra) };
      // One request at a time per key (see oneAtATime). Parallel calls wait their turn, each built after the last.
      return oneAtATime(agent, async () => {
        // The first record says how the request ended, whichever attempt ended it.
        const ended = async (d: string, rec: Rec) => {
          if (rec !== first) await store.put(first.key, { state: 'confirmed', digest: d, print: first.print });
          return d;
        };
        let rec = first;
        for (let n = 1; ; n++) {
          const prior = await store.get(rec.key);
          if (prior === undefined) break;
          const d = await settle(prior, rec);
          if (d !== null) return ended(d, rec);
          rec = { key: `${first.key}/${n}`, print: first.print };
        }
        await earlierFirst(agent, rec.key);
        const noLive = () => new Error('This key has no live session with that wallet: it was never approved, or it is paused, expired or revoked.');
        const build = (s: AppSession) => { const tx = new Transaction(); tx.setSender(agent); call(tx, s, fn, amount, extra); return tx; };
        const k = `${me}:${agent}`;
        // Anything that stops a request before it is signed (a refusal, a cap check here, a deleted allowance) may
        // come from a session that changed since: forget it and read it again once.
        const attempt = async (s: AppSession) => {
          let tx: Transaction;
          try { tx = build(s); } catch (e) { throw new Unsigned((e as Error)?.message ?? String(e)); }
          return ended(await run(tx, signer, rec), rec);
        };
        let s = known.get(k);
        const remembered = !!s && s.expiresMs > Date.now();
        if (!remembered) { s = (await live(me, agent)) ?? undefined; if (!s) throw noLive(); known.set(k, s); }
        try { return await attempt(s!); }
        catch (e) {
          known.delete(k);
          if (!remembered || !(e instanceof Unsigned)) throw e;
          const fresh = await live(me, agent);
          if (!fresh) throw noLive();
          known.set(k, fresh);
          return attempt(fresh);
        }
      });
    },
    manageTx(s, action) {
      if (!s || typeof s.id !== 'string' || typeof s.owner !== 'string') throw new Error('No session to manage. session() returns null when there is no live one; sessions() lists them all.');
      const isCap = typeof action === 'object' && action !== null && 'maxSpend' in action && Object.keys(action).length === 1;
      if (action !== 'pause' && action !== 'resume' && action !== 'revoke' && !isCap) throw new Error("action is 'pause', 'resume', 'revoke' or { maxSpend }. Nothing was built.");
      if (isCap && big('maxSpend', (action as { maxSpend: unknown }).maxSpend) <= 0n) throw new Error('maxSpend must be above 0. To stop the session, pause or revoke it.');
      const tx = new Transaction(); tx.setSender(s.owner);
      const session = tx.object(s.id);
      if (action === 'resume') tx.moveCall({ target: lib('resume'), typeArguments: [app], arguments: [session] });
      else if (typeof action === 'object') tx.moveCall({ target: lib('set_max_spend'), typeArguments: [app], arguments: [session, tx.pure.u64(action.maxSpend)] });
      else {
        tx.moveCall({ target: lib('pause'), typeArguments: [app], arguments: [session] });
        if (action === 'revoke' && s.allowance) revokeAllowance(tx, { capId: s.allowance.capId, allowanceId: s.allowance.id, coinType });
      }
      return tx;
    },
  };
}
