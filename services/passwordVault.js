import crypto from 'crypto';

// Reversible (encrypted) copy of MENTOR passwords, so an administrator can read a mentor's password
// on the Mentors page. Login never uses this: it is checked against the one-way hash in User.password.
//
// Format: v1$<iv base64>$<auth tag base64>$<ciphertext base64>   (AES-256-GCM)
// Key:    PASSWORD_VIEW_KEY, or JWT_SECRET when that is not set. Without either, no copy is stored.
const PREFIX = 'v1$';
const MIN_KEY_LENGTH = 32;

function getKey() {
  const raw = process.env.PASSWORD_VIEW_KEY || process.env.JWT_SECRET;
  if (!raw || raw.length < MIN_KEY_LENGTH) return null;
  return crypto.createHash('sha256').update(`stream-conferences:password-view:${raw}`).digest();
}

export function passwordVaultEnabled() {
  return getKey() !== null;
}

/** Returns the encrypted copy, or '' when no key is configured. */
export function encryptPassword(plain) {
  const key = getKey();
  if (!key || typeof plain !== 'string' || plain.length === 0) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}$${cipher.getAuthTag().toString('base64')}$${data.toString('base64')}`;
}

/** Returns the password, or '' when there is no copy, the key is missing or the key has changed. */
export function decryptPassword(stored) {
  const key = getKey();
  if (!key || typeof stored !== 'string' || !stored.startsWith(PREFIX)) return '';
  try {
    const [ivB64, tagB64, dataB64] = stored.slice(PREFIX.length).split('$');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}
