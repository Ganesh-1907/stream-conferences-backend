// Escapes untrusted text before it is placed inside an HTML email / page.
const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => MAP[ch]);
}

/**
 * True for a single, plain email address. Rejects lists ("a@x.com,b@y.com"), display names and
 * anything with whitespace/quotes/angle brackets, so a form field can never make our mail
 * server send one message to many recipients.
 */
export function isEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return false;
  return /^[^\s@,;<>()"]+@[^\s@,;<>()"]+\.[^\s@,;<>()"]+$/.test(value.trim());
}

/** Masks an email/username for display: "jane.doe@example.com" -> "j***@example.com". */
export function maskContact(value) {
  const str = String(value || '');
  const at = str.indexOf('@');
  if (at > 0) return `${str[0]}***${str.slice(at)}`;
  return str ? `${str[0]}***` : '***';
}
