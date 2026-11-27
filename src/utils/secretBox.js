import crypto from 'crypto';

/**
 * AES-256-GCM for secrets stored in the database (provider tokens). Format: `enc:v1:<iv>:<tag>:<ciphertext>` (base64).
 *  - TOKEN_ENCRYPTION_KEY: any secret of 32+ characters (hashed to a 256-bit key). Generate one with: openssl rand -base64 48
 *  - Key not set: values are stored as they are (development) and a warning is printed once.
 *  - Values without the prefix are legacy plain text: they are returned as they are and become encrypted the next time they are saved.
 *  - encrypt is idempotent, so a value that is already encrypted is never encrypted twice.
 */
const PREFIX = 'enc:v1:';
let warned = false;

const key = () => {
  const secret = (process.env.TOKEN_ENCRYPTION_KEY || '').trim();
  if (!secret) return null;
  if (secret.length < 32) throw new Error('TOKEN_ENCRYPTION_KEY must be at least 32 characters');
  return crypto.createHash('sha256').update(secret).digest();
};

export const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);

export function encryptSecret(value) {
  if (typeof value !== 'string' || !value || isEncrypted(value)) return value;
  const k = key();
  if (!k) {
    if (!warned) {
      warned = true;
      console.warn('⚠️ TOKEN_ENCRYPTION_KEY is not set: provider tokens are stored in plain text');
    }
    return value;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}

export function decryptSecret(value) {
  if (!isEncrypted(value)) return value; // legacy plain text (or empty)
  const k = key();
  if (!k) throw new Error('TOKEN_ENCRYPTION_KEY is required to read encrypted tokens');
  const [iv, tag, data] = value.slice(PREFIX.length).split(':').map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
