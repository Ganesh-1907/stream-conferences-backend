import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { r2Enabled, getFromR2 } from '../services/r2.js';
import { buildContentDisposition } from '../services/downloadName.js';
import { safeServeHeaders } from '../services/fileTypes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.join(__dirname, '..', 'uploads');

const router = Router();

// Serve uploaded files. When R2 is configured the object is streamed from
// Cloudflare R2; otherwise it falls back to the local uploads directory.
router.get('/:key', async (req, res) => {
  const key = req.params.key;
  // Prevent path traversal
  if (key.includes('..') || key.includes('/') || key.includes('\\')) {
    return res.status(400).json({ error: 'Invalid key' });
  }
  // Optional ?name=<short-name>-brochure so downloads get a readable filename
  // instead of the random storage key.
  const disposition = buildContentDisposition(req.query.name, key);
  try {
    if (r2Enabled) {
      const obj = await getFromR2(key);
      const body = await obj.Body.transformToByteArray();
      // Type comes from the extension allow-list, not from the stored (uploader-supplied) type.
      const served = safeServeHeaders(key);
      for (const [name, value] of Object.entries(served.headers)) res.setHeader(name, value);
      if (disposition && !served.forceDownload) res.setHeader('Content-Disposition', disposition);
      res.setHeader('Content-Length', obj.ContentLength ?? body.length);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.send(Buffer.from(body));
    }
    // Local fallback
    const filePath = path.join(uploadDir, key);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File not found' });
    }
    const local = safeServeHeaders(key);
    for (const [name, value] of Object.entries(local.headers)) res.setHeader(name, value);
    if (disposition && !local.forceDownload) res.setHeader('Content-Disposition', disposition);
    return res.sendFile(filePath);
  } catch (error) {
    if (error && error.name === 'NoSuchKey') {
      return res.status(404).json({ error: 'File not found' });
    }
    console.error('File serve error:', error);
    return res.status(500).json({ error: 'Failed to serve file' });
  }
});

export default router;
