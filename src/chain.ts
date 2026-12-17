import { SuiGrpcClient } from '@mysten/sui/grpc';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';
import { GAS_URL, GRAPHQL_URL, GRPC_URL, SESSION_TYPE_PACKAGE, SITE } from './constants.js';

export type Network = 'mainnet' | 'testnet' | 'localnet';
export interface Endpoints { network: Network; site: string; gasUrl: string; graphqlUrl: string; client: SuiGrpcClient }
export interface EndpointOptions { site?: string; gasUrl?: string; graphqlUrl?: string; grpcUrl?: string; client?: SuiGrpcClient }

/** Each network's public endpoints. A local network is `sui start` on this machine (GraphQL needs --with-graphql). */
const NETWORKS: Record<Network, { grpc: string; graphql: string }> = {
  mainnet: { grpc: GRPC_URL, graphql: GRAPHQL_URL },
  testnet: { grpc: 'https://fullnode.testnet.sui.io:443', graphql: 'https://graphql.testnet.sui.io/graphql' },
  localnet: { grpc: 'http://127.0.0.1:9000', graphql: 'http://127.0.0.1:9125/graphql' },
};

export function endpoints(o: EndpointOptions = {}, network: Network = 'mainnet'): Endpoints {
  const n = NETWORKS[network];
  if (!n) throw new Error("network is 'mainnet', 'testnet' or 'localnet'.");
  const trim = (u: string) => u.replace(/\/$/, '');
  return {
    network, site: trim(o.site ?? SITE), gasUrl: trim(o.gasUrl ?? GAS_URL), graphqlUrl: o.graphqlUrl ?? n.graphql,
    client: o.client ?? new SuiGrpcClient({ network, baseUrl: o.grpcUrl ?? n.grpc }),
  };
}

export const flat = (j: any): any => j && typeof j === 'object' && 'fields' in j ? flat(j.fields) : j;

/** Exact six-decimal dollars. Refuses instead of rounding. */
export function micro(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0 || usd > 1_000_000) throw new Error('Use a positive USDC amount, at most 1,000,000.');
  const scaled = usd * 1e6;
  if (Math.abs(scaled - Math.round(scaled)) > 0.0001) throw new Error('USDC has at most six decimal places.');
  return BigInt(Math.round(scaled));
}

/** From the contract's Created events, the one wallet that approved `agent`, or null. Anyone can name any key in an
 *  approval (it only ever spends the namer's own money), so two different wallets is refused, never guessed. */
export function pickOwner(events: { owner?: unknown; agent?: unknown }[], agent: string): string | null {
  const me = normalizeSuiAddress(agent);
  const owners = new Set(events
    .filter((e) => typeof e.agent === 'string' && normalizeSuiAddress(e.agent) === me && typeof e.owner === 'string' && isValidSuiAddress(e.owner))
    .map((e) => normalizeSuiAddress(String(e.owner))));
  if (owners.size > 1) throw new Error('More than one wallet approved this session key. Pass the owner address yourself.');
  return owners.size ? [...owners][0] : null;
}

/** Newest approvals first, 50 a page. Sui's event index keeps a rolling window, so store the owner once found. */
export async function createdEvents(e: Endpoints, pages = 6): Promise<{ owner: string; agent: string }[]> {
  const type = `${SESSION_TYPE_PACKAGE}::prediction_agent::Created`;
  const out: { owner: string; agent: string }[] = [];
  let before: string | null = null;
  for (let page = 0; page < pages; page++) {
    const query: string = `{ events(filter: { type: "${type}" }, last: 50${before ? `, before: "${before}"` : ''}) { pageInfo { hasPreviousPage startCursor } nodes { contents { json } } } }`;
    const r: Response = await fetch(e.graphqlUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(15_000) });
    const ev: any = (await r.json().catch(() => null) as any)?.data?.events;
    if (!r.ok || !ev) throw new Error('Could not read approvals from Sui. Try again in a moment.');
    for (const n of [...(ev.nodes ?? [])].reverse()) { const c = n?.contents?.json; if (c) out.push({ owner: String(c.owner), agent: String(c.agent) }); }
    if (!ev.pageInfo?.hasPreviousPage || !ev.pageInfo.startCursor) break;
    before = ev.pageInfo.startCursor;
  }
  return out;
}

// === Did a request ever run? ===
// A request that is not on chain may be closed for good ("it never ran, nothing was spent") only on the word of one node
// that says, in the same reply, both "not found" and how far it had read. Sui stamps every gRPC reply with the node's
// epoch, time and oldest kept checkpoint. Two separate calls (0.4.1 read the epoch, then looked the digest up) can be
// answered by two nodes at different heights behind a load balancer.
//
// The stamps are added as the reply leaves, after the lookup, so a node catching up fast could have moved past them
// during the request. Every call here is cut off after 15 s, and a request is closed only a full day past its last
// chance by the node's own stamp, which no node catches up inside one call.

const ASK_MS = 15_000;
export const DAY_MS = 86_400_000;

/** One node's own progress, from the reply that answered. */
export interface NodeView { epoch: bigint; ms: number; lowest: bigint }

const num = (v: unknown): bigint | null => { const s = Array.isArray(v) ? v[0] : v; return typeof s === 'string' && /^\d+$/.test(s) ? BigInt(s) : null; };

export function nodeView(meta: unknown): NodeView | null {
  const m = (meta ?? {}) as Record<string, unknown>;
  const epoch = num(m['x-sui-epoch']), ms = num(m['x-sui-timestamp-ms']), lowest = num(m['x-sui-lowest-available-checkpoint']);
  return epoch === null || ms === null || lowest === null ? null : { epoch, ms: Number(ms), lowest };
}

/** Asks one node for `digest`. Null: that node has it. Otherwise it did not, and this is how far that same node had
 *  read. Anything else (down, slow, a reply without the stamps) throws: unknown is not missing. */
export async function absent(client: SuiGrpcClient, digest: string): Promise<NodeView | null> {
  try {
    await client.ledgerService.getTransaction({ digest, readMask: { paths: ['digest'] } }, { timeout: ASK_MS }).response;
    return null;
  } catch (e: any) {
    const v = e?.code === 'NOT_FOUND' ? nodeView(e.meta) : null;
    if (v) return v;
    throw new Error(`Could not ask Sui about this request (${digest}). Nothing was sent; try again.`);
  }
}

/** The epoch, newest checkpoint and chain id a node has, read when a request is signed. A node that lags gives lower
 *  numbers, which only make the request expire sooner and the later history check stricter. */
export async function tip(client: SuiGrpcClient): Promise<{ epoch: bigint; height: bigint; chain: string }> {
  let r: { epoch?: bigint; checkpointHeight?: bigint; chainId?: string } | null = null;
  try { r = await client.ledgerService.getServiceInfo({}, { timeout: ASK_MS }).response; } catch { /* below */ }
  if (typeof r?.epoch !== 'bigint' || typeof r?.checkpointHeight !== 'bigint' || typeof r?.chainId !== 'string' || !r.chainId) throw new Error('Could not read the current epoch from Sui. Nothing was sent; try again.');
  return { epoch: r.epoch, height: r.checkpointHeight, chain: r.chainId };
}

/** An epoch's first checkpoint and start time, or null when the node cannot say. */
export async function epochStart(client: SuiGrpcClient, epoch: bigint): Promise<{ first: bigint; ms: number } | null> {
  if (epoch < 0n) return null;
  try {
    const e = (await client.ledgerService.getEpoch({ epoch, readMask: { paths: ['first_checkpoint', 'start'] } }, { timeout: ASK_MS }).response).epoch;
    if (typeof e?.firstCheckpoint !== 'bigint' || !e.start) return null;
    return { first: e.firstCheckpoint, ms: Number(e.start.seconds) * 1000 + Math.floor((e.start.nanos ?? 0) / 1e6) };
  } catch { return null; }
}

/** A checkpoint at or before time `ms`: the first of the newest epoch that began by then. Walks back from `epoch` at
 *  most 20 epochs; null when it cannot say. */
export async function checkpointBy(client: SuiGrpcClient, ms: number, epoch: bigint): Promise<bigint | null> {
  for (let e = epoch; e >= 0n && epoch - e <= 20n; e--) {
    const s = await epochStart(client, e);
    if (!s) return null;
    if (s.ms <= ms) return s.first;
  }
  return null;
}

export const unknownHistory = (digest: string, from: bigint | null, lowest: bigint) => new Error(
  `This request (${digest}) is not on chain, but the node that answered no longer keeps transactions from when it was signed${from === null ? '' : ` (checkpoint ${from}; it keeps ${lowest} on)`}, so it cannot tell whether it ran. Nothing was sent. Ask a node that keeps full history (pass grpcUrl or client).`);
export const catchingUp = (digest: string) => new Error(`One Sui node has this request (${digest}) and another does not yet. Nothing was sent; try again in a moment.`);
