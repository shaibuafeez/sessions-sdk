import { isValidSuiAddress } from '@mysten/sui/utils';
import { PAYOUT_FLOOR_PCT } from './constants.js';
import type { Endpoints } from './chain.js';

export type Side = 'up' | 'down';
export type Round = '1m' | '5m' | '15m' | '1h' | '1d' | '1w';
export const ROUNDS: Round[] = ['1m', '5m', '15m', '1h', '1d', '1w'];

export interface Quote {
  marketId: string; queueId: string; side: Side; lowerTick: string; higherTick: string;
  budgetMicro: string; orderFeeMicro: string; feeReserveMicro: string; totalMicro: string; minQuantityMicro: string;
  payoutIfWinUsdc: number; minPayoutIfWinUsdc: number; closesAt: string; strikeUsd: number;
  quoteModel: string; quotedAt: string; validUntil: string; admissionCostMicro: string; estimatedQuantityMicro: string;
}

const uint = (v: unknown) => {
  if (typeof v !== 'string' || !/^\d{1,20}$/.test(v)) throw new Error('Refused: the quote has a malformed amount.');
  const n = BigInt(v);
  if (n > 18_446_744_073_709_551_615n) throw new Error('Refused: the quote has a malformed amount.');
  return n;
};

/** A price from the network is data, not an instruction. Everything the bet will sign is checked against what was
 *  asked for: the side, the cap, the fee arithmetic, the payout floor and the quote's ten-second life. */
export function checkQuote(j: Quote, side: Side, capMicro: bigint, now = Date.now()): Quote {
  const bad = (why: string): never => { throw new Error(`Refused: ${why} Nothing was signed.`); };
  if (!j || !isValidSuiAddress(j.marketId) || !isValidSuiAddress(j.queueId)) bad('the quote names an unknown round.');
  if (j.quoteModel !== 'builder-unsubsidized-v1') bad('the quote uses an unknown pricing model.');
  const quotedAt = Date.parse(j.quotedAt), validUntil = Date.parse(j.validUntil);
  if (!Number.isFinite(quotedAt) || !Number.isFinite(validUntil) || quotedAt > now + 1000 || validUntil <= now || validUntil <= quotedAt || validUntil > quotedAt + 10_000 || now - quotedAt > 10_000) bad('the quote is stale.');
  const lower = uint(j.lowerTick), higher = uint(j.higherTick);
  if (side === 'up' ? !(lower > 0n && lower < 1073741823n && higher === 1073741823n) : !(lower === 0n && higher > 0n && higher < 1073741823n)) bad('the quote is for the other side.');
  const total = uint(j.totalMicro), budget = uint(j.budgetMicro), fee = uint(j.orderFeeMicro), reserve = uint(j.feeReserveMicro), minimum = uint(j.minQuantityMicro);
  if (j.side !== side || total > capMicro || total === 0n || budget < 1_000_000n || minimum === 0n) bad('the quote changed the side or went over the amount.');
  if (budget + fee + reserve !== total || reserve !== budget / 100n) bad('the quote\'s fees do not add up.');
  const admission = uint(j.admissionCostMicro), estimated = uint(j.estimatedQuantityMicro);
  if (admission === 0n || admission > budget || admission > estimated || estimated === 0n || estimated % 10_000n !== 0n || minimum !== estimated * PAYOUT_FLOOR_PCT / 100n / 10_000n * 10_000n || Math.abs(j.payoutIfWinUsdc * 1e6 - Number(estimated)) > 1) bad('the quote\'s payout floor is wrong.');
  if (!Number.isFinite(Date.parse(j.closesAt)) || Date.parse(j.closesAt) <= now + 15_000) bad('this round is about to close.');
  if (![j.payoutIfWinUsdc, j.minPayoutIfWinUsdc, j.strikeUsd].every((n) => Number.isFinite(n) && n > 0) || j.minPayoutIfWinUsdc > j.payoutIfWinUsdc || Math.abs(j.minPayoutIfWinUsdc * 1e6 - Number(minimum)) > 1) bad('the quote\'s payout does not add up.');
  return j;
}

/** Bets go only on a round's opening price, so a round takes bets for its first seconds and then closes to new
 *  ones. This is thrown the rest of the time. */
export class NotOpen extends Error {
  constructor(readonly opensInSeconds: number) { super(`The next round opens in ${opensInSeconds} seconds, and bets go on its opening price. Nothing was signed.`); }
}

/** A fresh price for the running round, always on its opening price, for at most `usd` all in. */
export async function fetchQuote(e: Endpoints, side: Side, usd: number, round: Round, market?: string): Promise<Quote> {
  if (!ROUNDS.includes(round)) throw new Error('Rounds are 1m, 5m, 15m, 1h, 1d or 1w.');
  const r = await fetch(`${e.site}/api/prediction-agent/quote?${new URLSearchParams({ side, spend: usd.toFixed(2), cadence: round, ...(market ? { market } : {}) })}`, { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  const j = (await r.json().catch(() => ({}))) as Quote & { error?: string };
  if (!r.ok || j.error) {
    const wait = /opens in (\d+) seconds?/.exec(j.error ?? '');
    if (wait) throw new NotOpen(Number(wait[1]));
    throw new Error(j.error ?? `No price right now (status ${r.status}). Nothing was signed.`);
  }
  return j;
}

/** What a quote means, in one honest sentence. A queued bet is not a fill and not a win. */
export function payoutWords(q: Pick<Quote, 'side' | 'strikeUsd' | 'closesAt' | 'payoutIfWinUsdc' | 'minPayoutIfWinUsdc'>): string {
  const at = new Date(q.closesAt).toISOString().slice(11, 16);
  return `Pays about $${q.payoutIfWinUsdc.toFixed(2)} if BTC closes ${q.side === 'up' ? 'above' : 'below'} $${Math.round(q.strikeUsd).toLocaleString('en-US')} at ${at} UTC. ` +
    `If BTC moves before it fills, the payout can come in lower, never below $${q.minPayoutIfWinUsdc.toFixed(2)}; below that the order is refunded.`;
}
