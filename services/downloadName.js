import path from 'path';

const MAX_NAME_LENGTH = 100;

/**
 * Build a safe Content-Disposition header value for a stored file.
 *
 * `requestedName` comes from the `?name=` query string (e.g. "icmlhs-brochure").
 * It is reduced to [a-z0-9._-] so it can never inject header characters, and
 * the extension of the stored key (".pdf", ".docx", ...) is appended when the
 * requested name does not already end with it.
 *
 * Returns null when no usable name was requested, so the caller sends no
 * header and the browser keeps its default behaviour.
 */
export function buildContentDisposition(requestedName, storedKey) {
  if (typeof requestedName !== 'string') return null;

  const base = requestedName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, MAX_NAME_LENGTH);
  if (!base) return null;

  const ext = path.extname(String(storedKey || '')).toLowerCase();
  const filename = ext && !base.endsWith(ext) ? `${base}${ext}` : base;

  return `attachment; filename="${filename}"`;
}
