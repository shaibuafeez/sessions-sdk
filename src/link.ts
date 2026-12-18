/** Sign in from another device.
 *
 *  The device that will act for someone (a browser tab, a bot, a robot, a command-line tool) makes its own session
 *  key and shows a link or a QR code. The person scans it with their phone; Slush (or any Sui wallet) opens your
 *  approve page, where they check that the code matches the one on the device and approve one limit. The device
 *  waits for that approval on chain (`app.waitForSession`) and is signed in.
 *
 *  Nothing secret moves: the device's key never leaves the device, and the person's key never leaves their wallet.
 *  The link carries only the device's public address and the name it gives itself. */
import { encodeQR } from 'qr';
import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';

export interface SignInRequest {
  /** Your approve page, naming this device's key. Opens in any browser with a Sui wallet. */
  url: string;
  /** The same page inside the Slush app. Put this one in the QR code: a phone camera opens Slush straight on it. */
  slushUrl: string;
  /** The device's session key address. */
  agent: string;
  /** Six digits from the key. Show them on the device; the approve page shows them too, so the person can check
   *  they are approving this device and not another. A check against mix-ups, not a secret. */
  code: string;
  /** The name the device gave itself, cleaned, or null. */
  device: string | null;
}

const local = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');

/** Letters, digits, spaces and a few marks, at most 40 characters: a name to show, never markup. */
function cleanDevice(d: unknown): string | null {
  if (d == null || d === '') return null;
  if (typeof d !== 'string') throw new Error('device is a short name, like "Chrome on Mac".');
  const s = d.normalize('NFKC').replace(/[^\p{L}\p{N} .,'()_-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  return s || null;
}

function address(agent: unknown): string {
  if (typeof agent !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(agent) || !isValidSuiAddress(agent)) throw new Error('agent must be the session key\'s full Sui address (0x and 64 hex characters).');
  return normalizeSuiAddress(agent);
}

/** Six digits from a session key's address, "482 913". The same key always gives the same code. */
export function pairingCode(agent: string): string {
  const hex = address(agent).slice(-12);
  const n = BigInt(`0x${hex}`) % 1_000_000n;
  const s = n.toString().padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

/** A page opened inside the Slush app (my.slush.app/browse). On a phone with Slush a camera scan lands there; on
 *  anything else it opens Slush on the web. */
export function slushLink(pageUrl: string): string {
  const u = new URL(pageUrl);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local(u.hostname))) throw new Error('The page must be https.');
  return `https://my.slush.app/browse/${encodeURIComponent(u.toString())}`;
}

/** For the device: the link and code to show. `approveUrl` is your own page that reads the request (`readSignIn`),
 *  shows the code and the limits you offer, and asks the wallet to sign `app.openTx`. Your page's own query
 *  parameters are kept; `agent` and `device` are added. */
export function signInRequest(o: { approveUrl: string; agent: string; device?: string }): SignInRequest {
  if (!o || typeof o.approveUrl !== 'string') throw new Error('Pass approveUrl: your approve page.');
  const agent = address(o.agent);
  const device = cleanDevice(o.device);
  let u: URL;
  try { u = new URL(o.approveUrl); } catch { throw new Error('approveUrl is not a full URL (https://...).'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local(u.hostname))) throw new Error('approveUrl must be https (http only on localhost).');
  u.searchParams.set('agent', agent);
  if (device) u.searchParams.set('device', device); else u.searchParams.delete('device');
  const url = u.toString();
  return { url, slushUrl: slushLink(url), agent, code: pairingCode(agent), device };
}

/** For your approve page: which device is asking, and the code to show next to the approve button. Throws on a link
 *  that names no key. The device name is whatever the link says: show it as the device's own words. */
export function readSignIn(from: string | URL | URLSearchParams): { agent: string; device: string | null; code: string } {
  const q = from instanceof URLSearchParams ? from : new URL(String(from)).searchParams;
  const agent = address(q.get('agent'));
  return { agent, device: cleanDevice(q.get('device')), code: pairingCode(agent) };
}

/** A QR code for any text, usually `request.slushUrl`. 'svg' for a page (an <svg> string, black on transparent: put
 *  it on a light background); 'text' for a terminal (block characters, two rows per line, light on dark). */
export function qrCode(text: string, format: 'svg' | 'text' = 'svg'): string {
  if (typeof text !== 'string' || !text) throw new Error('Pass the text to encode.');
  if (format === 'svg') return encodeQR(text, 'svg', { ecc: 'medium', border: 2 });
  if (format === 'text') return encodeQR(text, 'ascii', { ecc: 'medium', border: 2 });
  throw new Error("format is 'svg' or 'text'.");
}
