import crypto from 'crypto';

// Password hashing with Node's built-in scrypt (no extra dependency).
// Stored format: scrypt$<salt base64>$<hash base64>
const PREFIX = 'scrypt$';
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

const scrypt = (password, salt) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS, (err, key) => (err ? reject(err) : resolve(key)));
  });

export function isHashed(stored) {
  return typeof stored === 'string' && stored.startsWith(PREFIX);
}

export async function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(plain, salt);
  return `${PREFIX}${salt.toString('base64')}$${key.toString('base64')}`;
}

// Compares two strings without leaking their contents through timing.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Checks a password against the stored value.
 * Returns { valid, needsUpgrade }. needsUpgrade is true when the stored value is still an old
 * plain-text password that matched, so the caller can replace it with a hash.
 */
export async function verifyPassword(plain, stored) {
  if (typeof plain !== 'string' || plain.length === 0 || typeof stored !== 'string' || stored.length === 0) {
    return { valid: false, needsUpgrade: false };
  }
  if (isHashed(stored)) {
    const [, saltB64, hashB64] = stored.split('$');
    if (!saltB64 || !hashB64) return { valid: false, needsUpgrade: false };
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await scrypt(plain, Buffer.from(saltB64, 'base64'));
    return { valid: expected.length === actual.length && crypto.timingSafeEqual(expected, actual), needsUpgrade: false };
  }
  // Legacy plain-text value (from before hashing was introduced).
  const valid = safeEqual(plain, stored);
  return { valid, needsUpgrade: valid };
}
