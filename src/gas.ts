// Yosuku's gas station pays the gas of session transactions, so neither the person nor the session key needs SUI.
// Its policy allows only the session contract's calls. A transaction it refuses was never run.
import type { Signer } from '@mysten/sui/cryptography';
import type { Transaction } from '@mysten/sui/transactions';
import { isValidSuiAddress, normalizeSuiAddress, toBase64 } from '@mysten/sui/utils';
import type { Endpoints } from './chain.js';

export async function station(e: Endpoints): Promise<string> {
  const r = await fetch(`${e.gasUrl}/status`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  const j = (await r?.json().catch(() => null)) as { address?: string; network?: string } | null;
  if (!r?.ok || !j?.address || !isValidSuiAddress(j.address) || !/mainnet/i.test(String(j.network ?? ''))) throw new Error('The gas station is not answering. Nothing was signed.');
  return normalizeSuiAddress(j.address);
}

/** One random coin from the station's pool, so two transactions at once never lock the same gas coin. */
export async function pinGas(e: Endpoints, tx: Transaction, sponsor: string, budget: bigint) {
  const query = `{ address(address: "${sponsor}") { objects(first: 50, filter: { type: "0x2::coin::Coin<0x2::sui::SUI>" }) { nodes { address version digest contents { json } } } } }`;
  const r = await fetch(e.graphqlUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(8000) });
  const nodes: { address: string; version: number | string; digest: string; contents?: { json?: { balance?: string } } }[] = ((await r.json().catch(() => null)) as any)?.data?.address?.objects?.nodes ?? [];
  const usable = nodes.filter((n) => BigInt(n.contents?.json?.balance ?? '0') >= budget + 10_000_000n);
  if (!usable.length) throw new Error('The gas station is busy. Try again in a moment. Nothing was signed.');
  const c = usable[Math.floor(Math.random() * usable.length)];
  tx.setGasBudget(budget);
  tx.setGasOwner(sponsor);
  tx.setGasPayment([{ objectId: c.address, version: String(c.version), digest: c.digest }]);
}

const body = async (bytes: Uint8Array, signer: Signer) => JSON.stringify({ sender: signer.toSuiAddress(), txBytes: toBase64(bytes), txSignature: (await signer.signTransaction(bytes)).signature });

/** The station's dry run checks its policy and never reads the signature, but the request needs the field. A
 *  placeholder fills it, so nothing that could execute these bytes leaves this machine before the real send. If a
 *  station ever demands a real signature here, the dry run fails and nothing is sent. */
const NO_SIGNATURE = toBase64(new Uint8Array(97));

/** Would the station pay for these exact bytes? Signs nothing and executes nothing. Returns null for yes, or the
 *  reason. `sender` is the address that will sign for real (a Signer is accepted for its address only). */
export async function sponsorDryRun(e: Endpoints, bytes: Uint8Array, sender: Signer | string): Promise<string | null> {
  try {
    const from = typeof sender === 'string' ? sender : sender.toSuiAddress();
    if (!isValidSuiAddress(from)) return 'not a Sui address';
    const payload = JSON.stringify({ sender: normalizeSuiAddress(from), txBytes: toBase64(bytes), txSignature: NO_SIGNATURE });
    const r = await fetch(`${e.gasUrl}/sponsor?dryRun=true`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, signal: AbortSignal.timeout(12_000) });
    const j = (await r.json().catch(() => ({}))) as { dryRun?: boolean; error?: string };
    return r.ok && j.dryRun ? null : (j.error ?? `status ${r.status}`);
  } catch (err) { return err instanceof Error ? err.message : String(err); }
}

export class Refused extends Error {}
export class Uncertain extends Error {}

/** Submit through the station. `Refused` means it never ran. `Uncertain` means check the chain before retrying. */
export async function sponsorSubmit(e: Endpoints, bytes: Uint8Array, signer: Signer): Promise<string> {
  const r = await fetch(`${e.gasUrl}/sponsor?waitForExecution=false`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await body(bytes, signer), signal: AbortSignal.timeout(60_000) });
  const j = (await r.json().catch(() => ({}))) as any;
  const digest = j?.Transaction?.digest ?? j?.FailedTransaction?.digest ?? j?.digest;
  if (digest) return String(digest);
  if (r.status >= 400 && r.status < 500) throw new Refused(`The gas station refused this before it ran, so nothing was spent (${String(j?.error ?? `status ${r.status}`).slice(0, 160)}).`);
  throw new Uncertain('The gas station did not say whether the transaction ran. Check the chain before retrying.');
}
