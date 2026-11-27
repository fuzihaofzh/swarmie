import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_BYTES = 1024;
const PREFIX = 'scrypt-v1';

export function isPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= MAX_PASSWORD_BYTES;
}

export function isNewPassword(value: unknown): value is string {
  return isPassword(value) && value.length >= MIN_PASSWORD_LENGTH;
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `${PREFIX}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function isLegacyHash(hash: string): boolean {
  return /^[a-f0-9]{64}$/.test(hash);
}

export function isPasswordHash(hash: string): boolean {
  return isLegacyHash(hash) || /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{64}$/.test(hash);
}

export async function verifyPassword(password: unknown, hash: string): Promise<boolean> {
  if (!isPassword(password)) return false;
  if (isLegacyHash(hash)) {
    return timingSafeEqual(createHash('sha256').update(password).digest(), Buffer.from(hash, 'hex'));
  }
  if (!isPasswordHash(hash)) return false;
  const [, salt, expected] = hash.split('$');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex')), Buffer.from(expected, 'hex'));
}
