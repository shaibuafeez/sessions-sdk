import { SuiGrpcClient } from '@mysten/sui/grpc';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';
import { GAS_URL, GRAPHQL_URL, GRPC_URL, SESSION_TYPE_PACKAGE, SITE } from './constants.js';

export interface Endpoints { site: string; gasUrl: string; graphqlUrl: string; client: SuiGrpcClient }
export interface EndpointOptions { site?: string; gasUrl?: string; graphqlUrl?: string; grpcUrl?: string; client?: SuiGrpcClient }

export function endpoints(o: EndpointOptions = {}): Endpoints {
  const trim = (u: string) => u.replace(/\/$/, '');
  return {
    site: trim(o.site ?? SITE), gasUrl: trim(o.gasUrl ?? GAS_URL), graphqlUrl: o.graphqlUrl ?? GRAPHQL_URL,
    client: o.client ?? new SuiGrpcClient({ network: 'mainnet', baseUrl: o.grpcUrl ?? GRPC_URL }),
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
