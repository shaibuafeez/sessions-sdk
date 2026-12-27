/** Your app pays the gas for its session keys, so no key has to hold SUI.
 *
 *  Pass a `Sponsor` to `defineApp` and `act()` names it as the gas owner. Gas comes from the sponsor's address
 *  balance, never from a coin object, so any number of keys can act at once and a cut-off request locks nothing.
 *
 *  The sponsor signs first and the session key signs last. Until the key has signed, a transaction cannot run, so a
 *  sponsor that refuses, times out or goes quiet leaves nothing behind. Once the key has signed, both signatures are
 *  recorded before anything is sent, and a retry sends exactly those again without asking the sponsor. */
import type { Signer } from '@mysten/sui/cryptography';
import { Transaction } from '@mysten/sui/transactions';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';
import { verifyTransactionSignature } from '@mysten/sui/verify';
import { sameType } from './allowance.js';
import { why, type AppConfig } from './app.js';
import { endpoints, tip, type EndpointOptions, type Endpoints } from './chain.js';

export interface Sponsor {
  /** Pays the gas, from the SUI in its address balance. */
  address: string;
  /** Sign exactly these transaction bytes and return the signature, or throw to refuse. `signal` aborts when `act`
   *  stops waiting (30 seconds). In a browser or on a device, send the bytes to your server and sign there. */
  sign(request: { bytes: Uint8Array; signal?: AbortSignal }): Promise<string>;
}

/** What a transaction asks the sponsor to pay for, read from its bytes. */
export interface SponsorAsk {
  /** The session key. */
  sender: string;
  /** The wallet whose allowance it spends. */
  owner: string;
  fn: string;
  amount: bigint;
  /** The most gas it can cost you, in MIST. */
  gasBudget: bigint;
  /** The transaction's digest, the same one `act` returns. */
  digest: string;
}

export interface GasSponsorOptions extends EndpointOptions {
  /** The key that pays. Keep it on your server and keep only working money on it. */
  signer: Signer;
  /** The functions of your module you pay for, like ['charge']. When `extra` calls other Move functions, list each
   *  in full too ('0xabc::price::read'). Anything else is refused. */
  functions: string[];
  /** The most gas one action may cost you, in MIST (1 SUI is 1_000_000_000). */
  maxGas: bigint;
  /** Your own last word, asked just before signing: is `sender` the caller's own key, and is it within its daily limit?
   *  Anything but true refuses. */
  allow?: (ask: SponsorAsk) => boolean | Promise<boolean>;
}

const SPONSOR_MS = 30_000;
const fnName = /^[a-z][a-z0-9_]*$/;
const target = (t: string) => { const [p, m, f] = t.split('::'); return `${normalizeSuiAddress(p)}::${m}::${f}`; };

/** Does any command spend the coin that pays the gas? With a sponsor, that is the sponsor's money. */
function spendsGasCoin(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  if ((v as { $kind?: unknown }).$kind === 'GasCoin') return true;
  return Object.values(v).some(spendsGasCoin);
}

/** The built transaction must cost the sponsor its gas and nothing else, and the sponsor must have that gas in its
 *  address balance. A simulation does not check the second: it counts the sponsor's coins too and passes, and Sui then
 *  refuses the real thing, after it was signed and recorded. */
export async function paysFromBalance(client: Endpoints['client'], sponsor: string, bytes: Uint8Array): Promise<void> {
  const { gasData, commands } = Transaction.from(bytes).getData();
  if (spendsGasCoin(commands)) throw new Error('extra spends the gas coin (tx.gas, or tx.coin without useGasCoin: false), and with a sponsor that is the sponsor\'s money. Nothing was signed.');
  if (gasData.payment?.length !== 0 || !gasData.owner || normalizeSuiAddress(gasData.owner) !== normalizeSuiAddress(sponsor)) throw new Error('The gas would not come from the sponsor\'s address balance. Nothing was signed.');
  const has = BigInt((await client.getBalance({ owner: sponsor, coinType: '0x2::sui::SUI' })).balance.addressBalance ?? 0), needs = BigInt(gasData.budget ?? 0);
  if (has < needs) throw new Error(`The sponsor (${sponsor}) has ${has} MIST in its address balance and this needs ${needs}. Send it SUI with 0x2::coin::send_funds; SUI in coins does not count. Nothing was signed.`);
}

export function checkSponsor(s: Sponsor): Sponsor {
  if (typeof s?.address !== 'string' || !isValidSuiAddress(s.address) || typeof s.sign !== 'function') throw new Error('sponsor needs an address (a complete Sui address) and a sign function.');
  return s;
}

/** Get the sponsor's signature over `bytes`, and check it before the session key signs: a wrong one found later would
 *  leave a recorded request that can never run. */
export async function sponsorSignature(s: Sponsor, bytes: Uint8Array): Promise<string> {
  const failed = (reason: string) => new Error(`The sponsor did not sign for the gas: ${reason.slice(0, 300)}. The session key signed nothing, so nothing can run and nothing was spent. Try again with the same requestId.`);
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let signature: unknown;
  try {
    signature = await Promise.race([
      s.sign({ bytes: bytes.slice(), signal: stop.signal }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`no answer in ${SPONSOR_MS / 1000} seconds`)); stop.abort(); }, SPONSOR_MS); }),
    ]);
  } catch (e) { throw failed(String((e as Error)?.message ?? e)); }
  finally { clearTimeout(timer); }
  if (typeof signature !== 'string') throw failed('it returned no signature');
  // `offline` exists only in version 3; as a variable it compiles with version 2 too, which ignores it.
  const check = { offline: true as const, address: s.address };
  try { await verifyTransactionSignature(bytes, signature, check); }
  catch (e) { throw failed(`its signature is not ${s.address}'s over this transaction (${String((e as Error)?.message ?? e).slice(0, 120)})`); }
  return signature;
}

/** The paying side, for your server or for a bot that holds both keys. It signs only a transaction that `act()` would
 *  build for this app: one listed function of your module, one allowance spend, gas within `maxGas` from its own
 *  address balance, valid now and at most until the next epoch ends, and passing Sui's own simulation. It throws with
 *  the reason otherwise.
 *
 *  It cannot know who is asking: anyone can name any session key. So know your caller, and in `allow` check that
 *  `sender` is that caller's own key and limit how often each may ask. */
export function gasSponsor(config: Pick<AppConfig, 'package' | 'module' | 'coinType' | 'network'>, options: GasSponsorOptions): Sponsor {
  const { signer, functions, maxGas, allow } = options;
  if (typeof maxGas !== 'bigint' || maxGas <= 0n) throw new Error('maxGas is the most gas one action may cost you, in MIST: a bigint above 0, like 10_000_000n.');
  if (!Array.isArray(functions) || !functions.some((f) => fnName.test(f))) throw new Error("functions lists what you pay for in your module, like ['charge'].");
  const mine = new Set<string>(), helpers = new Set<string>();
  for (const f of functions) {
    if (fnName.test(f)) mine.add(target(`${config.package}::${config.module}::${f}`));
    else if (/^0x[0-9a-fA-F]{1,64}::[A-Za-z_]\w*::[A-Za-z_]\w*$/.test(f)) helpers.add(target(f));
    else throw new Error(`functions has ${JSON.stringify(f)}: use a function name of your module, or a full 0x…::module::function.`);
  }
  const net = endpoints(options, config.network ?? 'mainnet');
  const address = normalizeSuiAddress(signer.toSuiAddress());
  const no = (reason: string) => new Error(`Not sponsored: ${reason}`);

  /** Read what the bytes do, and refuse whatever `act()` would not have built. Nothing here asks the network. */
  function read(bytes: Uint8Array) {
    let tx: Transaction;
    try { tx = Transaction.from(bytes); } catch { throw no('these are not a transaction\'s bytes.'); }
    const d = tx.getData();
    if (!d.sender || normalizeSuiAddress(d.sender) === address) throw no('the sender must be a session key, not the sponsor.');
    if (!d.gasData.owner || normalizeSuiAddress(d.gasData.owner) !== address) throw no('it names another gas owner.');
    if (d.gasData.payment?.length !== 0) throw no('gas must come from the sponsor\'s address balance, not from a coin.');
    const gasBudget = BigInt(d.gasData.budget ?? 0);
    if (gasBudget <= 0n || gasBudget > maxGas) throw no(`it may cost ${gasBudget} MIST of gas, and the most allowed is ${maxGas}.`);
    if (spendsGasCoin(d.commands)) throw no('it spends the gas coin, which is the sponsor\'s money.');
    let call: string | null = null;
    for (const c of d.commands) {
      if (c.$kind === 'MakeMoveVec') continue;
      if (c.$kind !== 'MoveCall') throw no(`${c.$kind} is not something a session's action does.`);
      const t = target(`${c.MoveCall.package}::${c.MoveCall.module}::${c.MoveCall.function}`);
      if (mine.has(t)) {
        if (call) throw no('it makes more than one action.');
        if (c.MoveCall.typeArguments.length !== 1 || !sameType(c.MoveCall.typeArguments[0], config.coinType)) throw no('it spends another coin.');
        call = c.MoveCall.function;
      } else if (!helpers.has(t)) throw no(`it calls ${t}, which is not one of the functions paid for.`);
    }
    if (!call) throw no('it calls none of the functions paid for.');
    // One draw, from an owner's allowance. A withdrawal can also name the sponsor's own balance.
    const draws = d.inputs.flatMap((i) => i.$kind === 'FundsWithdrawal' ? [i.FundsWithdrawal] : []);
    const from = draws[0]?.withdrawFrom, amount = draws[0]?.reservation;
    if (draws.length !== 1 || from?.$kind !== 'SenderAllowance' || amount?.$kind !== 'MaxAmountU64') throw no('it must spend one allowance, and nothing else.');
    const owner = normalizeSuiAddress(from.SenderAllowance.funder);
    if (owner === address) throw no('it spends the sponsor\'s own allowance.');
    const v = d.expiration?.$kind === 'ValidDuring' ? d.expiration.ValidDuring : null;
    if (!v || v.minEpoch == null || v.maxEpoch == null || v.minTimestamp != null || v.maxTimestamp != null) throw no('it has no epoch limits.');
    return { tx, sender: normalizeSuiAddress(d.sender), owner, fn: call, amount: BigInt(amount.MaxAmountU64), gasBudget, minEpoch: BigInt(v.minEpoch), maxEpoch: BigInt(v.maxEpoch), chain: String(v.chain) };
  }

  return {
    address,
    async sign({ bytes }) {
      if (!(bytes instanceof Uint8Array)) throw no('pass the transaction\'s bytes.');
      // A copy of its own (a Buffer's slice would share memory), so what was checked is what is signed.
      const mine_ = Uint8Array.from(bytes);
      const { tx, minEpoch, maxEpoch, chain, ...ask } = read(mine_);
      const now = await tip(net.client);
      if (chain !== now.chain) throw no('it is for another network.');
      // Sui runs it only between these epochs. One that starts later could be saved up and all sent at once.
      if (minEpoch > now.epoch || maxEpoch > now.epoch + 1n || maxEpoch < now.epoch) throw no(`it is valid from epoch ${minEpoch} to ${maxEpoch}, and it is epoch ${now.epoch}.`);
      // A transaction that fails on chain still costs gas.
      const sim = await net.client.simulateTransaction({ transaction: mine_, checksEnabled: true, include: { effects: true } });
      const done = sim.Transaction ?? sim.FailedTransaction;
      if (!done.status.success) throw no(`Sui would refuse it: ${why(done.status.error)}`);
      await paysFromBalance(net.client, address, mine_);
      if (allow && await allow({ ...ask, digest: await tx.getDigest() }) !== true) throw no('the app\'s own limit said no.');
      return (await signer.signTransaction(mine_)).signature;
    },
  };
}
