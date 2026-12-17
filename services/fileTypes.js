import path from 'path';

// Allow-list of file types that may be uploaded and served. Anything else (HTML, JS, XML, PHP,
// executables, ...) is refused on upload and, for files that already exist, served as a plain
// download so it can never run as a page on the API's origin.
export const ALLOWED_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
};

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx'
};

// Extensions whose content must be binary / document data, never markup.
const NON_MARKUP = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'
]);

/**
 * Validates an uploaded file (multer memory file) and returns { ext, contentType }.
 * Throws an Error with a user-facing message when the file is not acceptable.
 * `allowedExts` optionally narrows the list (e.g. abstracts accept only documents).
 */
export function validateUpload(file, allowedExts = null) {
  if (!file) throw new Error('No file uploaded');

  let ext = '';
  const name = String(file.originalname || '');
  if (name.includes('.')) {
    const candidate = `.${name.split('.').pop().toLowerCase()}`;
    if (/^\.[a-z0-9]{1,5}$/.test(candidate)) ext = candidate;
  }
  if (!ext || !ALLOWED_TYPES[ext]) {
    // Fall back to the declared MIME type only if it maps to an allowed extension.
    ext = MIME_TO_EXT[file.mimetype] || '';
  }
  if (!ext || !ALLOWED_TYPES[ext] || (allowedExts && !allowedExts.includes(ext))) {
    throw new Error(
      allowedExts
        ? `This file type is not allowed. Please upload a ${allowedExts.map((e) => e.slice(1).toUpperCase()).join(', ').replace(/, ([^,]*)$/, ' or $1')} file.`
        : 'This file type is not allowed. Please upload an image, PDF or Word document.'
    );
  }

  if (NON_MARKUP.has(ext)) {
    const head = Buffer.from(file.buffer.subarray(0, 512)).toString('latin1').replace(/^[\s﻿]+/, '');
    if (head.startsWith('<')) {
      throw new Error('The file content does not match its type.');
    }
  }
  return { ext, contentType: ALLOWED_TYPES[ext] };
}

/**
 * Headers for serving a stored file safely. The Content-Type is derived from the file extension
 * (never from whatever the uploader claimed), sniffing is disabled, and types outside the
 * allow-list are forced to download.
 */
export function safeServeHeaders(key) {
  const ext = path.extname(String(key || '')).toLowerCase();
  const headers = { 'X-Content-Type-Options': 'nosniff' };
  const type = ALLOWED_TYPES[ext];
  if (!type) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Disposition'] = 'attachment';
    return { headers, forceDownload: true };
  }
  headers['Content-Type'] = type;
  if (ext === '.svg') {
    // Still renders in <img>, but scripts can never run if the file is opened directly.
    headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }
  return { headers, forceDownload: false };
}
