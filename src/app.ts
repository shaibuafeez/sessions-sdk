/** Sessions for your own protocol.
 *
 *  Your Move module defines an app type and calls `yosuku_sessions::session::open` and `::spend` (see
 *  move/example). This is the client for it: the owner's one approval, the list of sessions, the arguments a
 *  session key needs to act, and pause, resume, cap and revoke. */
import type { Signer } from '@mysten/sui/cryptography';
import { Transaction, type TransactionArgument, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';
import { allowanceWithdrawal, coinsToAddressBalance, listAllowances, proposeForApp, revokeAllowance, sameType } from './allowance.js';
import { WEEK_MS } from './constants.js';
import { endpoints, flat, type EndpointOptions, type Endpoints } from './chain.js';
import { memoryStore, type Store } from './store.js';

/** Where the yosuku_sessions library is published. Filled in per network as it ships; until then pass `sessions`. */
export const DEPLOYMENTS: Record<string, { package: string; registry: string } | null> = { mainnet: { package: '0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e', registry: '0x0d80a707c5b0cc12f68d879c0248192f8071347b4ff75fadc05c9c5242a0e2bd' }, testnet: null };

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
  /** The yosuku_sessions library, when it is not the network's published one (a local network, your own copy). */
  sessions?: { package: string; registry: string };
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
  /** Exactly which of the owner's coin objects to move into their address balance (allowances spend the address
   *  balance, not coin objects). Default: only what the session can ever spend, its lifetime cap, less what the
   *  address balance already holds. For SUI the default takes it from the gas coin and keeps 0.1 SUI for gas.
   *  Pass [] to move nothing. */
  coinIds?: string[];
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
   *  simulate, sign, send. `owner` is the wallet that approved this key: store it at approval. Give a `requestId`
   *  and reuse it on a retry: it is recorded before sending, so the action can never run twice (use a durable
   *  `store`). Returns the digest. */
  act(o: { signer: Signer; owner: string; fn: string; amount: bigint; extra?: (tx: Transaction) => TransactionArgument[]; requestId?: string }): Promise<string>;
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

export function defineApp(config: AppConfig, options: AppOptions = {}): App {
  const network = config.network ?? 'mainnet';
  const sessionsAt = config.sessions ?? DEPLOYMENTS[network];
  if (!sessionsAt) throw new Error(`The sessions library has no published address on ${network} yet. Pass sessions: { package, registry }.`);
  for (const [k, v] of Object.entries({ package: config.package, 'sessions.package': sessionsAt.package, 'sessions.registry': sessionsAt.registry })) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error(`${k} is not a Sui id.`);
  }
  if (!/^[a-z][a-z0-9_]*$/.test(config.module)) throw new Error('module must be a Move module name, like subscription.');
  const fnName = /^[a-z][a-z0-9_]*$/;
  if (!fnName.test(config.openFunction ?? 'open')) throw new Error('openFunction must be a Move function name.');
  const net = endpoints(options);
  const store = options.store ?? memoryStore();
  const sessionsPackage = normalizeSuiAddress(sessionsAt.package);
  const lib = (name: string) => `${sessionsPackage}::session::${name}`;
  const mine = (name: string) => `${config.package}::${config.module}::${name}`;
  const { coinType } = config;
  const app = `${normalizeSuiAddress(config.package)}::${config.module}::${config.appType ?? pascal(config.module)}`;
  const registry = sessionsAt.registry;

  /** Move into the owner's address balance only what the session can ever spend, less what is already there. The
   *  rest of their coins stay as they are. */
  async function fundUpTo(tx: Transaction, owner: string, cap: bigint) {
    const { balance } = await net.client.getBalance({ owner, coinType });
    const need = cap - BigInt(balance.addressBalance ?? 0);
    if (need <= 0n) return;
    if (sameType(coinType, '0x2::sui::SUI')) {
      // SUI coins also pay this transaction's gas: take the amount from the gas coin and leave enough for gas.
      const move = need < BigInt(balance.coinBalance ?? 0) - SUI_GAS_KEPT ? need : BigInt(balance.coinBalance ?? 0) - SUI_GAS_KEPT;
      if (move <= 0n) return;
      const [part] = tx.splitCoins(tx.gas, [move]);
      tx.moveCall({ target: '0x2::coin::send_funds', typeArguments: [coinType], arguments: [part, tx.pure.address(owner)] });
      return;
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
    if (!used.length) return;
    coinsToAddressBalance(tx, owner, coinType, used, total > need ? need : undefined);
  }

  async function openTx(o: OpenOptions): Promise<Transaction> {
    if (!isValidSuiAddress(o.owner) || !isValidSuiAddress(o.agent)) throw new Error('Use complete Sui addresses.');
    if (normalizeSuiAddress(o.owner) === normalizeSuiAddress(o.agent)) throw new Error('The session key must be a different address from the wallet.');
    if (o.maxSpend <= 0n || o.perWindow < o.maxSpend) throw new Error('maxSpend must be positive and no larger than perWindow.');
    if (!(o.days > 0) || o.days > 3650) throw new Error('days must be more than 0 and at most 3650.');
    const windowMs = o.windowMs ?? WEEK_MS;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error('windowMs must be a whole number of milliseconds above 0.');
    const windows = BigInt(Math.max(1, Math.ceil((o.days * 86_400_000) / windowMs)));
    const lifetimeCap = o.lifetimeCap ?? o.perWindow * windows;
    if (lifetimeCap < o.maxSpend) throw new Error('lifetimeCap must be at least maxSpend.');
    const tx = new Transaction(); tx.setSender(o.owner);
    if (o.coinIds) coinsToAddressBalance(tx, o.owner, coinType, o.coinIds);
    else await fundUpTo(tx, o.owner, lifetimeCap);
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
  const seen = (p: any, print: string): string => {
    if (!p) throw new Error('This request is already recorded, but its record could not be read. Check the chain before retrying.');
    if (p.print !== print) throw new Error('This requestId belongs to a different action. Nothing was sent.');
    if (p.state === 'confirmed' && typeof p.digest === 'string') return p.digest;
    throw new Error(`This request is already pending or uncertain${p.digest ? ` (${p.digest})` : ''}. Check it on chain; do not send it again under a new id.`);
  };
  const run = async (tx: Transaction, signer: Signer, rec?: Rec): Promise<string> => {
    tx.setSenderIfNotSet(signer.toSuiAddress());
    const bytes = await tx.build({ client: net.client });
    const sim = await net.client.simulateTransaction({ transaction: bytes, checksEnabled: true, include: { effects: true } });
    const done = sim.Transaction ?? sim.FailedTransaction;
    if (!done.status.success) throw new Error(`Refused by the chain's own simulation; nothing was signed: ${JSON.stringify(done.status.error).slice(0, 300)}`);
    // Write the intent down before signing, so a timeout or a second process can never send it twice.
    if (rec) {
      const digest = await Transaction.from(bytes).getDigest();
      if (!await store.create(rec.key, { state: 'pending', digest, print: rec.print })) return seen(await store.get(rec.key), rec.print);
    }
    const { signature } = await signer.signTransaction(bytes);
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
  const execute: App['execute'] = (tx, signer) => run(tx, signer);

  return {
    config, net, openTx, sessions, ownerOf, spendArgs, call, execute,
    session: live,
    async act({ signer, owner, fn, amount, extra, requestId }) {
      if (typeof owner !== 'string' || !isValidSuiAddress(owner)) throw new Error('Pass owner: the wallet that approved this key. Store it at approval (ownerOf finds it once). A key never guesses its owner.');
      if (requestId !== undefined && !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new Error('requestId is 8 to 80 letters, digits, _ or -. Reuse it on a retry.');
      const agent = signer.toSuiAddress();
      let rec: Rec | undefined;
      if (requestId !== undefined) {
        rec = { key: `act/${await sha(`${app}:${normalizeSuiAddress(owner)}:${agent}:${requestId}`)}`, print: await sha(JSON.stringify([fn, amount.toString()])) };
        const prior = await store.get(rec.key);
        if (prior !== undefined) return seen(prior, rec.print);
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
