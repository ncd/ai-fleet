import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM envelope for hub_api credentials. The account id is bound as AAD so a ciphertext
 * copied onto another account row fails to decrypt. In production the master key comes from a
 * KMS / OS keychain, never from the database.
 */
export function assertMasterKey(key: Buffer): void {
  if (key.length !== 32) throw new Error('Hub master key must be 32 bytes');
}

export function encryptSecret(key: Buffer, plaintext: string, aad: string): string {
  assertMasterKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

export function decryptSecret(key: Buffer, blob: string, aad: string): string {
  assertMasterKey(key);
  const buf = Buffer.from(blob, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
