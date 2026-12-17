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
import { absent, catchingUp, endpoints, epochStart, flat, tip, unknownHistory, type EndpointOptions, type Endpoints } from './chain.js';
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
  /** Default 'mainnet'. */
  network?: 'mainnet' | 'testnet' | 'localnet';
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
}

const text = new TextEncoder();
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const SUI_GAS_KEPT = 100_000_000n;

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

export function defineApp(config: AppConfig, options: AppOptions = {}): App {
  const network = config.network ?? 'mainnet';
  const sessionsAt = config.sessions ?? DEPLOYMENTS[network];
  if (!sessionsAt) throw new Error(`The sessions library has no published address on ${network} yet. Pass sessions: { package, registry }.`);
  for (const [k, v] of Object.entries({ package: config.package, 'sessions.package': sessionsAt.package, 'sessions.registry': sessionsAt.registry, 'sessions.publishedAt': sessionsAt.publishedAt ?? sessionsAt.package })) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error(`${k} is not a Sui id.`);
  }
  if (!/^[a-z][a-z0-9_]*$/.test(config.module)) throw new Error('module must be a Move module name, like subscription.');
  const fnName = /^[a-z][a-z0-9_]*$/;
  if (!fnName.test(config.openFunction ?? 'open')) throw new Error('openFunction must be a Move function name.');
  const net = endpoints(options);
  const store = options.store ?? memoryStore();
  const sessionsPackage = normalizeSuiAddress(sessionsAt.package);
  // Calls run the newest version, so its version checks apply; types are named by the first version, as Sui keeps them.
  const lib = (name: string) => `${normalizeSuiAddress(sessionsAt.publishedAt ?? sessionsAt.package)}::session::${name}`;
  const mine = (name: string) => `${config.package}::${config.module}::${name}`;
  const { coinType } = config;
  const app = `${normalizeSuiAddress(config.package)}::${config.module}::${config.appType ?? pascal(config.module)}`;
  const registry = sessionsAt.registry;

  /** Plan to move into the owner's address balance only what the session can ever spend, less what is already
   *  there. The rest of their coins stay as they are. */
  async function plan(owner: string, target: bigint, lifetimeCap: bigint): Promise<Funding & { coins: string[] | 'gas'; whole: boolean }> {
    const { balance } = await net.client.getBalance({ owner, coinType });
    const inAddressBalance = BigInt(balance.addressBalance ?? 0);
    const need = target - inAddressBalance;
    const done = (moving: bigint, coins: string[] | 'gas', whole = false) => ({ target, lifetimeCap, cap: lifetimeCap, inAddressBalance, moving, short: need > moving ? need - moving : 0n, coins, whole });
    if (need <= 0n) return done(0n, []);
    if (sameType(coinType, '0x2::sui::SUI')) {
      // SUI coins also pay this transaction's gas: take the amount from the gas coin and leave enough for gas.
      const spare = BigInt(balance.coinBalance ?? 0) - SUI_GAS_KEPT;
      return done(spare <= 0n ? 0n : need < spare ? need : spare, 'gas');
    }
    const coins: { objectId: string; balance: bigint }[] = []; let cursor: string | null = null;
    for (;;) {
      const r = await net.client.listCoins({ owner, coinType, ...(cursor ? { cursor } : {}) });
      coins.push(...r.objects.map((c) => ({ objectId: c.objectId, balance: BigInt(c.balance) })));
      if (coins.length > 100) throw new Error('This wallet holds too many separate coins of this type. Merge them first.');
      if (!r.hasNextPage) break;
      if (!r.cursor) throw new Error('Could not finish reading the wallet. Try again.');
      cursor = r.cursor;
    }
    // Largest first, and only as many coins as the amount needs.
    coins.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
    const used: string[] = []; let total = 0n;
    for (const c of coins) { if (total >= need) break; used.push(c.objectId); total += c.balance; }
    // Every coin picked goes in whole unless they hold more than the session needs.
    return done(total > need ? need : total, used, total <= need);
  }

  function limits(o: OpenOptions) {
    if (!isValidSuiAddress(o.owner) || !isValidSuiAddress(o.agent)) throw new Error('Use complete Sui addresses.');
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
  function putIn(tx: Transaction, owner: string, f: Awaited<ReturnType<typeof plan>>, ifShort: 'refuse' | 'fund-part' | undefined) {
    if (f.short > 0n && (ifShort ?? 'refuse') === 'refuse') {
      const kept = f.coins === 'gas' ? ', keeping 0.1 SUI for gas' : '';
      throw new Error(`This needs ${f.target} in the address balance, but the wallet can put in ${f.inAddressBalance + f.moving}${kept} (smallest units). Add funds, ask for less (fund, perWindow), or pass ifShort: 'fund-part' to go ahead with what is there. Nothing was built.`);
    }
    if (f.moving > 0n && f.coins === 'gas') {
      const [part] = tx.splitCoins(tx.gas, [f.moving]);
      tx.moveCall({ target: '0x2::coin::send_funds', typeArguments: [coinType], arguments: [part, tx.pure.address(owner)] });
    } else if (f.moving > 0n && f.coins !== 'gas') {
      coinsToAddressBalance(tx, owner, coinType, f.coins, f.whole ? undefined : f.moving);
    }
  }

  async function funding(o: OpenOptions): Promise<Funding> {
    const { lifetimeCap, target } = limits(o);
    const { inAddressBalance, moving, short } = await plan(o.owner, target, lifetimeCap);
    return { target, lifetimeCap, inAddressBalance, moving, short, cap: lifetimeCap };
  }

  async function topUpTx(o: { owner: string; upTo: bigint; ifShort?: 'refuse' | 'fund-part' }): Promise<Transaction> {
    if (!isValidSuiAddress(o.owner)) throw new Error('Use a complete Sui address.');
    if (typeof o.upTo !== 'bigint' || o.upTo <= 0n) throw new Error('upTo is an amount above 0, in the coin\'s smallest unit.');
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
    const [objects, allowances] = await Promise.all([
      Promise.all(ids.map(async (id) => { const o = await net.client.getObject({ objectId: id, include: { json: true } }); return { id, type: String(o.object.type), j: flat(o.object.json) }; })),
      listAllowances(net.client, owner, coinType),
    ]);
    const now = Date.now();
    return objects.flatMap(({ id, type, j }): AppSession[] => {
      // The registry lists every app's sessions; keep this app's.
      const inner = /::session::Session<(.+)>$/.exec(type)?.[1];
      if (!inner || !sameType(inner, app)) return [];
      if (agent && normalizeSuiAddress(String(j.agent)) !== normalizeSuiAddress(agent)) return [];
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
    if (!isValidSuiAddress(agent)) throw new Error('Use a complete Sui address.');
    const me = normalizeSuiAddress(agent);
    // Objects, not events: Sui's event index keeps a rolling window, the object index keeps everything.
    const type = `${sessionsPackage}::session::Session<${app}>`;
    const owners = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 400; page++) {
      const query: string = `{ objects(filter: { type: "${type}" }, first: 50${after ? `, after: "${after}"` : ''}) { pageInfo { hasNextPage endCursor } nodes { asMoveObject { contents { json } } } } }`;
      const r: Response = await fetch(net.graphqlUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(15_000) });
      const objs: any = (await r.json().catch(() => null) as any)?.data?.objects;
      if (!r.ok || !objs) throw new Error('Could not read sessions from Sui. Try again in a moment, or pass the owner yourself.');
      for (const n of objs.nodes ?? []) {
        const j = n?.asMoveObject?.contents?.json;
        if (j && typeof j.agent === 'string' && normalizeSuiAddress(j.agent) === me && isValidSuiAddress(String(j.owner))) owners.add(normalizeSuiAddress(String(j.owner)));
      }
      if (owners.size > 1) throw new Error('More than one wallet opened a session for this key. Pass the owner address yourself.');
      if (!objs.pageInfo?.hasNextPage) return owners.size ? [...owners][0] : null;
      if (!objs.pageInfo.endCursor) throw new Error('Could not finish reading sessions from Sui. Try again, or pass the owner yourself.');
      after = objs.pageInfo.endCursor;
    }
    throw new Error('This app has too many sessions to search by key. Pass the owner address yourself.');
  }

  const spendArgs: App['spendArgs'] = (tx, s, amount) => {
    if (!s.allowance) throw new Error('This session was revoked.');
    if (amount <= 0n || amount > s.maxSpend) throw new Error(`This session can spend at most ${s.maxSpend} at a time.`);
    return [tx.object(s.id), tx.object(s.allowance.id), allowanceWithdrawal(tx, { allowanceId: s.allowance.id, funder: s.owner, amount, coinType })];
  };
  const call: App['call'] = (tx, s, fn, amount, extra) => {
    if (!fnName.test(fn)) throw new Error('fn must be a Move function name.');
    tx.moveCall({ target: mine(fn), typeArguments: [coinType], arguments: [...spendArgs(tx, s, amount), ...(extra?.(tx) ?? []), tx.object.clock()] });
  };
  const live = async (owner: string, agent: string) => (await sessions(owner, agent)).find((s) => s.state === 'on') ?? null;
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
  /** Send signed bytes and record the result. Sending the same bytes twice runs them once: Sui keys a transaction
   *  by its digest. */
  const send = async (bytes: Uint8Array, signature: string, rec?: Rec): Promise<string> => {
    const res = await net.client.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true } });
    if (res.$kind === 'FailedTransaction') {
      // It ran and failed on chain: nothing was spent, so the same request may be tried again.
      if (rec) await store.delete(rec.key);
      throw new Error(`The transaction failed on chain (${res.FailedTransaction.digest}); nothing was spent.`);
    }
    if (res.$kind !== 'Transaction' || res.Transaction.effects?.status.success !== true) throw new Error('The transaction did not succeed. Check the chain before retrying.');
    if (rec) await store.put(rec.key, { state: 'confirmed', digest: res.Transaction.digest, print: rec.print });
    await net.client.waitForTransaction({ digest: res.Transaction.digest, timeout: 60_000 }).catch(() => {});
    return res.Transaction.digest;
  };
  const expired = (p: { digest: string; expires: string }) => new Error(`This request (${p.digest}) never reached Sui, and it was signed to run only until epoch ${p.expires}. It can no longer run, so nothing was spent by it. To do the action now, use a new requestId.`);
  /** A request that is already recorded. Confirmed: its digest. Cut off: look it up on chain; landed is confirmed,
   *  failed is forgotten (null: nothing was spent, so it may be built again), not there and still valid is sent again
   *  as the same signed bytes, and not there a full epoch after its expiry is closed for good with that answer. */
  const settle = async (p: any, rec: Rec): Promise<string | null> => {
    if (!p) throw new Error('This request is already recorded, but its record could not be read. Check the chain before retrying.');
    if (p.print !== rec.print) throw new Error('This requestId belongs to a different action. Nothing was sent.');
    if (typeof p.digest !== 'string') throw new Error('This request is already pending or uncertain. Check it on chain; do not send it again under a new id.');
    if (p.state === 'confirmed') return p.digest;
    if (p.state === 'expired') throw expired(p);
    const seen = await lookup(p.digest);
    if (seen === 'done') { await store.put(rec.key, { state: 'confirmed', digest: p.digest, print: rec.print }); return p.digest; }
    if (seen === 'failed') { await store.delete(rec.key); return null; }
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
      try { return await send(fromBase64(p.bytes), p.signature, rec); }
      catch (e) {
        const m = String((e as Error)?.message ?? e);
        if (/failed on chain/.test(m)) return null;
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
    if (rec) { const t = await tip(net.client); expires = t.epoch + 1n; from = t.height; tx.setExpiration({ Epoch: String(expires) }); }
    const bytes = await tx.build({ client: net.client });
    const sim = await net.client.simulateTransaction({ transaction: bytes, checksEnabled: true, include: { effects: true } });
    const done = sim.Transaction ?? sim.FailedTransaction;
    if (!done.status.success) throw new Error(`Refused by the chain's own simulation; nothing was signed: ${JSON.stringify(done.status.error).slice(0, 300)}`);
    const { signature } = await signer.signTransaction(bytes);
    // Write the signed transaction down before sending, so a timeout, a crash or a second process can never send a
    // different one for the same request, and a retry can finish this one.
    if (rec) {
      const digest = await Transaction.from(bytes).getDigest();
      if (!await store.create(rec.key, { state: 'pending', digest, print: rec.print, bytes: toBase64(bytes), signature, expires: String(expires), from: String(from) })) {
        const d = await settle(await store.get(rec.key), rec);
        if (d === null) throw new Error('An earlier attempt of this request failed on chain; nothing was spent. Try again.');
        return d;
      }
    }
    return send(bytes, signature, rec);
  };
  const execute: App['execute'] = (tx, signer) => run(tx, signer);

  return {
    config, net, openTx, funding, topUpTx, sessions, ownerOf, spendArgs, call, execute,
    session: live,
    async act({ signer, owner, fn, amount, extra, requestId }) {
      if (typeof owner !== 'string' || !isValidSuiAddress(owner)) throw new Error('Pass owner: the wallet that approved this key. Store it at approval (ownerOf finds it once). A key never guesses its owner.');
      if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new Error('Pass a requestId of 8 to 80 letters, digits, _ or -, naming this action (an order id). Reuse it on a retry.');
      if (!fnName.test(fn)) throw new Error('fn must be a Move function name.');
      const agent = signer.toSuiAddress();
      const rec: Rec = { key: `act/${await sha(`${app}:${normalizeSuiAddress(owner)}:${agent}:${requestId}`)}`, print: await fingerprint(fn, amount, extra) };
      const prior = await store.get(rec.key);
      if (prior !== undefined) {
        const d = await settle(prior, rec);
        if (d !== null) return d;
      }
      const s = await live(normalizeSuiAddress(owner), agent);
      if (!s) throw new Error('This key has no live session with that wallet: it was never approved, or it is paused, expired or revoked.');
      const tx = new Transaction(); tx.setSender(agent);
      call(tx, s, fn, amount, extra);
      return run(tx, signer, rec);
    },
    manageTx(s, action) {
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
