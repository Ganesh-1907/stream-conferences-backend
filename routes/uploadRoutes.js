import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { requireUser } from '../middleware/auth.js';
import { r2Enabled, uploadToR2, r2Status } from '../services/r2.js';
import { validateUpload } from '../services/fileTypes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Keep file in memory so we can stream it to R2 (or fall back to disk).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 } // 5 MB max limit
});

const router = Router();

// Upload a single file. When R2 is configured the file is stored in Cloudflare R2
// and served via GET /api/files/:key. Otherwise it falls back to local disk.
router.post(['/', '/upload'], requireUser, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File size exceeds 5MB limit. Please compress your file to 5MB or less.' });
    }
    if (err) {
      return res.status(400).json({ error: err.message || 'File upload error' });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Only images, PDFs and Office documents; the stored type comes from the extension allow-list,
    // never from what the uploader claims.
    let info;
    try {
      info = validateUpload(req.file);
    } catch (validationError) {
      return res.status(400).json({ error: validationError.message });
    }
    const key = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${info.ext}`;

    if (r2Enabled) {
      await uploadToR2(key, req.file.buffer, info.contentType);
      return res.status(201).json({ url: `/api/files/${key}`, storage: 'r2', key });
    }

    // Local fallback
    fs.writeFileSync(path.join(uploadDir, key), req.file.buffer);
    return res.status(201).json({ url: `/uploads/${key}`, storage: 'local', key });
  } catch (error) {
    console.error('Upload error:', error);
    return res.status(500).json({ error: 'Failed to upload file' });
  }
});

// Storage status (helpful for verifying R2 integration)
router.get('/status', requireUser, (req, res) => {
  res.json(r2Status());
});

export default router;
