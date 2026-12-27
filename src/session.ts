import type { Signer } from '@mysten/sui/cryptography';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';
import { allowanceWithdrawal } from './allowance.js';
import { BET_GAS, BS_SVI, BS_VALUES, BTC_MARKET_TYPE, CONFIG, DESK, HOUSE_BUILDER, HOUSE_BUILDER_FEE, MAX_BUILDER_FEE, ORACLES, PYTH, SESSION_BET_PACKAGE, SESSION_PACKAGE, SESSION_TYPE_PACKAGE, SWEEP_GAS, USDC, VENUE_ORDERS, VENUE_PREDICT } from './constants.js';
import { absent, catchingUp, checkpointBy, createdEvents, DAY_MS, endpoints, micro, pickOwner, tip, unknownHistory, type EndpointOptions, type Endpoints } from './chain.js';
import { pinGas, Refused, sponsorDryRun, sponsorSubmit, station } from './gas.js';
import { checkLimits, readSessions, type Limits, type SessionInfo } from './owner.js';
import { checkQuote, fetchQuote, NotOpen, payoutWords, type Quote, type Round, type Side } from './quote.js';
import { memoryStore, type Store } from './store.js';
import { deriveSessionKey } from './keys.js';

const fn = (name: string) => `${SESSION_PACKAGE}::prediction_agent::${name}`;
const text = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha = async (s: string) => hex(await crypto.subtle.digest('SHA-256', text.encode(s)));
const money = (m: bigint) => `$${(Number(m) / 1e6).toFixed(2)}`;

export interface SessionOptions extends EndpointOptions {
  /** Where sent bets are remembered. Default forgets on exit: pass a durable one in a bot. */
  store?: Store;
  /** Your own DeepBook builder code, to earn on the bets your app places: up to 1% of each payout
   *  (`feePerContract` on a 1e9 scale, so 10_000_000 is 1%). It comes out of the bet's own budget. */
  builder?: { id: string; feePerContract: bigint };
}

export interface BetRequest {
  side: Side;
  /** The most this bet may cost, fees included. */
  usd: number;
  /** Default '1m'. A bet is always on the running round, at its opening price. */
  round?: Round;
  /** 8 to 80 letters, digits, _ or -. Reuse it on a retry and the bet can never be placed twice. */
  requestId: string;
  /** Run the exact transaction on a mainnet node with every check on, then stop: nothing signed, nothing spent. */
  dryRun?: boolean;
  /** Bets go only on a round's opening price. True: when the round is past its open, wait for the next one (at
   *  most `maxWaitMs`, default 90 s) and bet there. False (default): throw `NotOpen` with the seconds to wait. */
  waitForOpen?: boolean;
  maxWaitMs?: number;
}

export interface BetReceipt {
  state: 'queued'; digest: string; side: Side; marketId: string; queueId: string; record: string; sessionId: string;
  /** All in: the stake, the venue's order fee and the 1% reserve. */
  totalUsd: number; paysUsd: number; minPaysUsd: number; strikeUsd: number; closesAt: string;
  /** One sentence for the person. Queued is not filled and not won. */
  say: string;
}
export interface BetCheck { dryRun: true; wouldSpendUpToUsd: number; side: Side; paysUsd: number; minPaysUsd: number; strikeUsd: number; closesAt: string; say: string }

interface Pending { plan: string; queue: string; record: string; closesAtMs: number }

/** A session: a key that lives in your bot, browser or robot, and can spend only what one person approved for it.
 *
 *  The key is not the person's key. It holds none of their money. On its own it can do nothing; after they approve
 *  a limit in their wallet it can place bets inside that limit, and send winnings and refunds back to them. It can
 *  never send their money anywhere else, and they can end it from their wallet at any time. */
export class Session {
  readonly address: string;
  readonly net: Endpoints;
  private readonly store: Store;
  private readonly builder: { id: string; feePerContract: bigint };
  private knownOwner: string | null = null;

  constructor(readonly signer: Signer, options: SessionOptions = {}) {
    this.address = signer.toSuiAddress();
    this.net = endpoints(options);
    this.store = options.store ?? memoryStore();
    this.builder = options.builder ?? { id: HOUSE_BUILDER, feePerContract: HOUSE_BUILDER_FEE };
    if (!isValidSuiAddress(this.builder.id) || this.builder.feePerContract < 0n || this.builder.feePerContract > MAX_BUILDER_FEE) throw new Error('The builder fee can be at most 1% (10_000_000).');
  }

  /** A brand new session key. Keep `secret` somewhere safe: it is the session. */
  static create(options?: SessionOptions): { session: Session; secret: string } {
    const kp = new Ed25519Keypair();
    return { session: new Session(kp, options), secret: kp.getSecretKey() };
  }

  /** Load a session from the secret `create` returned (a `suiprivkey…` string). */
  static fromSecret(secret: string, options?: SessionOptions): Session {
    return new Session(Ed25519Keypair.fromSecretKey(secret), options);
  }

  /** One session per user from a single master secret: the same master and id always give the same key, so a bot
   *  with a thousand users stores one secret and no key table. `master` needs at least 32 random bytes. */
  static async derive(master: Uint8Array | string, userId: string, options?: SessionOptions): Promise<Session> {
    return new Session(await deriveSessionKey(master, userId), options);
  }

  /** The page where the person approves this session with their own wallet (Slush, any Sui wallet, or Google
   *  sign-in). They see the limits and sign once. Send it to them however your app talks: a chat message, a QR code. */
  approvalLink(limits: Limits & { owner?: string }): string {
    checkLimits(limits);
    if (limits.owner != null && !isValidSuiAddress(limits.owner)) throw new Error('Use a complete Sui address.');
    const q = new URLSearchParams({ ...(limits.owner ? { owner: limits.owner } : {}), agent: this.address, bet: String(limits.perBet), week: String(limits.perWeek), days: String(limits.days) });
    return `${this.net.site}/agents/predict?${q}`;
  }

  /** Tell the session whose it is, when you already know (you stored it, or your own wallet UI did the approval). */
  setOwner(owner: string): this {
    if (!isValidSuiAddress(owner)) throw new Error('Use a complete Sui address.');
    this.knownOwner = normalizeSuiAddress(owner);
    return this;
  }

  /** The wallet that approved this session, read from the chain, or null if nobody has yet. Store it once found. */
  async owner(): Promise<string | null> {
    if (this.knownOwner) return this.knownOwner;
    const saved = await this.store.get<{ owner: string }>(`owner/${this.address}`);
    if (saved?.owner && isValidSuiAddress(saved.owner)) return this.knownOwner = normalizeSuiAddress(saved.owner);
    const found = pickOwner(await createdEvents(this.net), this.address);
    if (found) { this.knownOwner = found; await this.store.put(`owner/${this.address}`, { owner: found }).catch(() => {}); }
    return found;
  }

  /** Wait for the person to approve. Resolves with their wallet address, or null when the time runs out. */
  async waitForOwner({ timeoutMs = 600_000, everyMs = 4000 }: { timeoutMs?: number; everyMs?: number } = {}): Promise<string | null> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.owner().catch((e) => { if (/More than one wallet/.test(String(e?.message))) throw e; return null; });
      if (found || Date.now() + everyMs > until) return found;
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }

  private async need(): Promise<string> {
    const owner = await this.owner();
    if (!owner) throw new Error('Nobody has approved this session yet. Send them approvalLink() first.');
    return owner;
  }

  /** This session's limits as the chain has them now, or null when it was never approved. The newest live one wins. */
  async status(): Promise<SessionInfo | null> {
    const owner = await this.owner();
    if (!owner) return null;
    const all = await readSessions(this.net, owner, this.address);
    return all.find((s) => s.state === 'on') ?? all[0] ?? null;
  }

  /** A price for the running round, checked. Costs nothing. */
  async quote(side: Side, usd: number, round: Round = '1m'): Promise<Quote & { say: string }> {
    const q = checkQuote(await fetchQuote(this.net, side, usd, round), side, micro(usd));
    return { ...q, say: `${payoutWords(q)} Costs at most ${money(BigInt(q.totalMicro))}, fees included.` };
  }

  private buildBet(s: SessionInfo, q: Quote): Transaction {
    const tx = new Transaction(); tx.setSender(this.address);
    currentVenue(tx);
    const w = allowanceWithdrawal(tx, { allowanceId: s.allowance!.id, funder: s.owner, amount: BigInt(q.totalMicro), coinType: USDC });
    tx.moveCall({ target: `${SESSION_BET_PACKAGE}::prediction_agent::place_bet_with_builder`, arguments: [
      tx.object(s.id), tx.object(s.allowance!.id), w, tx.object(s.wrapper), tx.object(q.queueId), tx.object(q.marketId),
      tx.object(DESK), tx.object(CONFIG), tx.object(ORACLES), tx.object(PYTH), tx.object(BS_VALUES), tx.object(BS_SVI),
      tx.object(this.builder.id), tx.pure.u64(this.builder.feePerContract),
      tx.pure.u64(q.lowerTick), tx.pure.u64(q.higherTick), tx.pure.u64(q.budgetMicro), tx.pure.u64(q.minQuantityMicro), tx.object('0xacc'), tx.object.clock(),
    ] });
    return tx;
  }

  /** Place one Higher or Lower bet on Bitcoin, from the person's own wallet, inside the limit they approved.
   *
   *  Before anything is signed: the session's limits and the wallet's balance are read from the chain, the price is
   *  checked, the exact transaction is simulated with every check on, and the gas station is asked if it will pay.
   *  The result is `queued`: the venue fills it or refunds it seconds later. Queued is not filled and not won. */
  async bet(req: BetRequest & { dryRun: true }): Promise<BetCheck>;
  async bet(req: BetRequest): Promise<BetReceipt>;
  async bet(req: BetRequest): Promise<BetReceipt | BetCheck> {
    const { side, usd, round = '1m', requestId, dryRun = false, waitForOpen = false, maxWaitMs = 90_000 } = req;
    if (side !== 'up' && side !== 'down') throw new Error('Side is "up" or "down".');
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(requestId ?? '')) throw new Error('Pass a requestId of 8 to 80 letters, digits, _ or -, and reuse it on a retry.');
    const cap = micro(usd);
    const owner = await this.need();
    // Each attempt has a record of its own: the first under `first`, and after one that failed, `<first>/1`, `<first>/2`
    // (as in app.ts). A record is never deleted, so a slow process that still believes an old failure cannot clear the
    // way for a second bet.
    const first = `bet/${await sha(`${owner}:${this.address}:${requestId}`)}`;
    let key = first;
    const print = await sha(JSON.stringify([side, cap.toString(), round]));
    // What the receipt needs from the quote, kept with the pending record so a retry can finish it.
    type Terms = Pick<Quote, 'side' | 'marketId' | 'queueId' | 'strikeUsd' | 'closesAt' | 'payoutIfWinUsdc' | 'minPayoutIfWinUsdc'> & { sessionId: string };
    const finish = async (digest: string, events: { eventType: string; bcs: Uint8Array }[] | undefined, t: Terms): Promise<BetReceipt> => {
      const ev = events?.find((x) => x.eventType === `${SESSION_TYPE_PACKAGE}::prediction_agent::BetQueued`);
      if (!ev) throw new Error(`Transaction ${digest} confirmed but its receipt could not be read. Do not send it again.`);
      const r = bcs.struct('BetQueued', { plan: bcs.Address, owner: bcs.Address, wrapper: bcs.Address, market: bcs.Address, record: bcs.u64(), total_debit: bcs.u64(), budget: bcs.u64(), order_fee: bcs.u64(), application_fee: bcs.u64(), min_quantity: bcs.u64() }).parse(ev.bcs);
      const receipt: BetReceipt = {
        state: 'queued', digest, side: t.side, marketId: t.marketId, queueId: t.queueId, record: String(r.record), sessionId: t.sessionId,
        totalUsd: Number(r.total_debit) / 1e6, paysUsd: t.payoutIfWinUsdc, minPaysUsd: t.minPayoutIfWinUsdc, strikeUsd: t.strikeUsd, closesAt: t.closesAt,
        say: `Queued for at most ${money(BigInt(r.total_debit))}, fees included. ${payoutWords(t)} This is not a fill or a win yet; the venue fills it or refunds it.`,
      };
      await this.store.put(key, { state: 'confirmed', print, receipt });
      if (key !== first) await this.store.put(first, { state: 'confirmed', print, receipt });
      const pending = (await this.store.get<Pending[]>(`pending/${this.address}`)) ?? [];
      await this.store.put(`pending/${this.address}`, [...pending, { plan: t.sessionId, queue: t.queueId, record: String(r.record), closesAtMs: Date.parse(t.closesAt) }].slice(-200)).catch(() => {});
      return receipt;
    };
    const failed = async (digest: string) => { await this.store.put(key, { state: 'failed', digest, print }); return null; };
    const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);
    const closed = (p: { digest: string; terms: Terms }) => new Error(`This bet (${p.digest}) never reached Sui, and its round closed at ${hhmm(p.terms.closesAt)} UTC, so it can no longer be placed. Nothing was spent by it. To bet now, use a new requestId.`);
    /** A request already recorded. Confirmed: its receipt. Cut off: look its digest up on chain. Landed: finish the
     *  receipt. Failed, or refused by the gas station and not there: mark it failed (null; nothing was spent, so a
     *  fresh bet may go). Not there and its round still open: refuse for now. Not there a day after the round closed:
     *  it can never be placed; the id is closed with that answer, so a late retry never bets on a later round. */
    const settle = async (p: any): Promise<BetReceipt | null> => {
      if (!p) throw new Error('This request is already recorded, but its record could not be read. Check the chain before retrying.');
      if (p.print && p.print !== print) throw new Error('This requestId belongs to a different bet. No new bet was placed.');
      if (p.receipt) return p.receipt;
      if (p.state === 'closed' && p.terms) throw closed(p);
      if (p.state === 'failed') return null;
      if (typeof p.digest === 'string' && p.terms) {
        let r: Awaited<ReturnType<typeof this.net.client.getTransaction<{ effects: true; events: true }>>> | null = null;
        try { r = await this.net.client.getTransaction({ digest: p.digest, include: { effects: true, events: true } }); }
        catch (e: any) { if (!(e?.reason === 'notFound' || /not ?found/i.test(String(e?.message ?? e)))) throw new Error(`Could not ask Sui about this request (${p.digest}). Nothing was sent; try again.`); }
        if (r?.$kind === 'Transaction' && r.Transaction.effects?.status.success === true) return finish(p.digest, r.Transaction.events, p.terms);
        if (r?.$kind === 'FailedTransaction' || r?.Transaction?.effects?.status.success === false) return failed(p.digest);
        if (r) throw new Error(`Sui found this bet (${p.digest}) but not its result. Nothing was sent; try again.`);
        if (p.state === 'refused') return failed(p.digest);
        // Not found. Judged only by one node that says, in the same reply, "not found" and its own time (chain.ts).
        // A minute past the close the venue takes no more orders for this round; closed for good a day after that.
        const node = await absent(this.net.client, p.digest);
        if (!node) throw catchingUp(p.digest);
        const last = Date.parse(p.terms.closesAt) + 60_000;
        if (node.ms > last) {
          if (node.ms <= last + DAY_MS) throw new Error(`This bet (${p.digest}) is not on chain and its round closed at ${hhmm(p.terms.closesAt)} UTC, so it can no longer be placed. It is closed for good a day after the close; until then it is not certain. Nothing was sent.`);
          // Signed at most the longest round (a week) and the wait before its close, for records kept before 0.4.2.
          const from = typeof p.from === 'string' ? BigInt(p.from) : await checkpointBy(this.net.client, Date.parse(p.terms.closesAt) - 8 * DAY_MS, node.epoch);
          if (from === null || node.lowest > from) throw unknownHistory(p.digest, from, node.lowest);
          await this.store.put(key, { state: 'closed', digest: p.digest, print, terms: p.terms });
          throw closed(p);
        }
      }
      throw new Error(`This request is already pending or uncertain${p.digest ? ` (${p.digest})` : ''} and is not on chain yet. Check it on chain; do not send a new request for the same bet.`);
    };
    if (!dryRun) {
      for (let n = 1; ; n++) {
        const p = await this.store.get<any>(key);
        if (!p) break;
        const r = await settle(p);
        if (r) return r;
        key = `${first}/${n}`;
      }
    }

    const s = await this.status();
    if (!s || s.state !== 'on' || !s.allowance) throw new Error(`This session is ${s?.state ?? 'not approved'}. The person approves or resumes it in their wallet.`);
    if (cap > micro(s.perBet)) throw new Error(`This session can bet up to $${s.perBet.toFixed(2)} at a time.`);
    if (cap > BigInt(Math.round(s.leftThisWeek * 1e6))) throw new Error(`$${s.leftThisWeek.toFixed(2)} is left this week on this session.`);
    // The allowance spends the wallet's address balance only; USDC that arrived as coins after the approval is not in it.
    const bal = (await this.net.client.getBalance({ owner, coinType: USDC })).balance as { balance: string; addressBalance?: string; coinBalance?: string };
    const usable = BigInt(bal.addressBalance ?? bal.balance), inCoins = BigInt(bal.coinBalance ?? 0);
    if (usable < cap) {
      throw new Error(usable + inCoins >= cap
        ? `${money(inCoins)} of this wallet's USDC arrived after the approval and is not usable yet. Approving again (or renewing) brings it in. Nothing was signed.`
        : `The wallet has ${money(usable + inCoins)} USDC on Sui and this bet costs up to ${money(cap)}. Nothing was signed.`);
    }
    const sponsor = await station(this.net);

    // A round moves while it is priced. A refused admission (floor, stale pricer, last seconds) is a fresh quote, not
    // a failure; anything else stops at once. Nothing is signed for real until every check passes.
    const RETRY = /expiry_market|pricing|begin_enqueue|too close|stale|could not price|No suitable open|No affordable admission|about to close/i;
    let q!: Quote; let bytes!: Uint8Array; let last = '';
    const waitUntil = Date.now() + maxWaitMs;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        q = checkQuote(await fetchQuote(this.net, side, usd, round), side, cap);
        const m = await this.net.client.getObject({ objectId: q.marketId, include: { json: true } });
        const mj = m.object.json as { propbook_underlying_id?: string | number; expiry?: string | number } | null;
        if (m.object.type !== BTC_MARKET_TYPE || Number(mj?.propbook_underlying_id) !== 1 || Number(mj?.expiry) !== Date.parse(q.closesAt)) throw new Error('Refused: the quote names a round that is not the Bitcoin round on Sui. Nothing was signed.');
        const tx = this.buildBet(s, q);
        await pinGas(this.net, tx, sponsor, BET_GAS);
        bytes = await tx.build({ client: this.net.client });
        const sim = await this.net.client.simulateTransaction({ transaction: bytes, checksEnabled: true, include: { effects: true } });
        const done = sim.Transaction ?? sim.FailedTransaction;
        if (!done.status.success) throw new Error(`pricing preflight failed: ${JSON.stringify(done.status.error).slice(0, 240)}`);
        const refused = await sponsorDryRun(this.net, bytes, this.address);
        if (refused) throw new Error(`The gas station would not pay for this bet (${refused.slice(0, 120)}). Nothing was placed.`);
        checkQuote(q, side, cap);       // the checks above must not stretch the quote's ten seconds
        last = '';
        break;
      } catch (e) {
        if (e instanceof NotOpen) {
          const ms = e.opensInSeconds * 1000 + 1200;
          if (!waitForOpen || Date.now() + ms > waitUntil) throw e;
          await new Promise((r) => setTimeout(r, ms));
          attempt--; last = e.message;
          continue;
        }
        last = e instanceof Error ? e.message : String(e);
        if (!RETRY.test(last) || attempt === 2) throw new Error(attempt ? `${last} (after ${attempt + 1} fresh quotes; nothing was signed)` : last);
      }
    }
    if (last) throw new Error(last);
    if (dryRun) {
      return { dryRun: true, wouldSpendUpToUsd: Number(q.totalMicro) / 1e6, side, paysUsd: q.payoutIfWinUsdc, minPaysUsd: q.minPayoutIfWinUsdc, strikeUsd: q.strikeUsd, closesAt: q.closesAt,
        say: `Checked on mainnet without signing: this bet would go through right now. ${payoutWords(q)} Nothing was spent.` };
    }

    // Write the intent down before sending, so a timeout or a second process can never send it twice.
    const digestBefore = await Transaction.from(bytes).getDigest();
    // The checkpoint it is signed at, so a late retry can check that a node still holds that much history.
    const { height: from } = await tip(this.net.client);
    const terms: Terms = { side, marketId: q.marketId, queueId: q.queueId, strikeUsd: q.strikeUsd, closesAt: q.closesAt, payoutIfWinUsdc: q.payoutIfWinUsdc, minPayoutIfWinUsdc: q.minPayoutIfWinUsdc, sessionId: s.id };
    const record = { digest: digestBefore, print, terms, from: String(from) };
    if (!await this.store.create(key, { state: 'pending', ...record })) {
      const r = await settle(await this.store.get(key));
      if (!r) throw new Error('An earlier attempt of this bet did not go through; nothing was spent. Try again.');
      return r;
    }
    let digest: string;
    try { digest = await sponsorSubmit(this.net, bytes, this.signer); }
    catch (e) {
      // The station has the signed bet, so its "no" is checked on chain before another one goes.
      if (e instanceof Refused) await this.store.put(key, { state: 'refused', ...record });
      throw e;
    }
    const res = await this.net.client.waitForTransaction({ digest, timeout: 60_000, include: { effects: true, events: true } });
    if (res.$kind !== 'Transaction' || res.Transaction.effects?.status.success !== true) throw new Error(`The transaction did not confirm (${digest}). Retry with the same requestId: it looks it up on chain first.`);
    return finish(digest, res.Transaction.events, terms);
  }

  /** Send home whatever the session's account holds (winnings, refunds) and settle the 1% reserve of finished bets.
   *  The contract pays only the owner's wallet, whoever calls it. Simulated first: nothing to send, nothing sent.
   *  Returns the dollars that went to the owner. Call it on a timer, or after a round closes. */
  async sweep(): Promise<number> {
    const owner = await this.need();
    const plans = await readSessions(this.net, owner, this.address);
    if (!plans.length) return 0;
    const all = ((await this.store.get<Pending[]>(`pending/${this.address}`)) ?? []).filter((r) => r.closesAtMs > Date.now() - 7 * 86_400_000);
    const due = all.filter((r) => r.closesAtMs < Date.now() - 90_000);
    const build = (withFees: boolean) => {
      const tx = new Transaction(); tx.setSender(this.address);
      currentVenue(tx);
      for (const p of plans) {
        if (withFees) for (const r of due.filter((x) => x.plan === p.id)) tx.moveCall({ target: fn('finalize_fee'), arguments: [tx.object(p.id), tx.object(r.queue), tx.pure.u64(r.record)] });
        tx.moveCall({ target: fn('return_funds'), arguments: [tx.object(p.id), tx.object(p.wrapper), tx.object('0xacc'), tx.object.clock()] });
      }
      return tx;
    };
    const Returned = bcs.struct('Returned', { plan: bcs.Address, owner: bcs.Address, amount: bcs.u64() });
    const clear = () => this.store.put(`pending/${this.address}`, all.filter((r) => !due.includes(r))).catch(() => {});
    for (const withFees of due.length ? [true, false] : [false]) {
      const sim = await this.net.client.simulateTransaction({ transaction: build(withFees), include: { events: true, effects: true } }).catch(() => null);
      if (!(sim?.Transaction ?? sim?.FailedTransaction)?.status.success) continue;
      const events = sim?.Transaction?.events ?? [];
      const sent = events.filter((x) => x.eventType === `${SESSION_TYPE_PACKAGE}::prediction_agent::Returned`).reduce((n, x) => n + Number(Returned.parse(x.bcs).amount), 0);
      const fees = events.some((x) => x.eventType === `${SESSION_TYPE_PACKAGE}::prediction_agent::FeeFinalized`);
      if (!sent && !fees) { if (withFees) await clear(); return 0; }
      const tx = build(withFees);
      await pinGas(this.net, tx, await station(this.net), SWEEP_GAS);
      const digest = await sponsorSubmit(this.net, await tx.build({ client: this.net.client }), this.signer);
      const res = await this.net.client.waitForTransaction({ digest, timeout: 60_000, include: { effects: true } });
      if (res.$kind !== 'Transaction' || res.Transaction.effects?.status.success !== true) throw new Error(`The return did not confirm (${digest}). No bet was placed.`);
      if (withFees) await clear();
      return sent / 1e6;
    }
    return 0;
  }
}

/** Put the venue's versions in force into the transaction: three reads, no writes. A transaction uses one version
 *  of each package, so reading the newest moves the session contract's own calls onto it. */
export function currentVenue(tx: Transaction) {
  const policy = tx.moveCall({ target: `${VENUE_ORDERS}::desk::policy`, arguments: [tx.object(DESK)] });
  tx.moveCall({ target: `${VENUE_ORDERS}::delayed_execution_config::order_fee`, arguments: [policy] });
  tx.moveCall({ target: `${VENUE_PREDICT}::protocol_config::trading_paused`, arguments: [tx.object(CONFIG)] });
}
