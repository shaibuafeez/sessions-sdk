/** Session keys. A session key is an ordinary Sui key that lives in your bot, browser or robot. It is not the
 *  person's key and holds none of their money; what it may do is whatever sessions they approved for it. */
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

const text = new TextEncoder();

/** A brand new key. Keep `secret` (a `suiprivkey…` string) somewhere safe. */
export function newSessionKey(): { key: Ed25519Keypair; secret: string } {
  const key = new Ed25519Keypair();
  return { key, secret: key.getSecretKey() };
}

export function sessionKeyFromSecret(secret: string): Ed25519Keypair {
  return Ed25519Keypair.fromSecretKey(secret);
}

/** One key per user from a single master secret (HKDF-SHA256): the same master and id always give the same key,
 *  so a bot with a thousand users guards one secret and keeps no key table. */
export async function deriveSessionKey(master: Uint8Array | string, userId: string): Promise<Ed25519Keypair> {
  const raw = typeof master === 'string' ? text.encode(master) : master;
  if (raw.length < 32) throw new Error('The master secret needs at least 32 bytes.');
  if (!userId) throw new Error('Pass a user id.');
  const k = await crypto.subtle.importKey('raw', raw as BufferSource, 'HKDF', false, ['deriveBits']);
  const seed = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: text.encode('yosuku-sessions/v1'), info: text.encode(userId) }, k, 256);
  return Ed25519Keypair.fromSecretKey(new Uint8Array(seed));
}
