import { Router } from 'express';
import { listGalleryItems, createGalleryItem, deleteGalleryItem } from '../controllers/galleryController.js';
import { requireUser } from '../middleware/auth.js';

const router = Router();

router.get('/', listGalleryItems);
router.post('/', requireUser, createGalleryItem);
router.delete('/:id', requireUser, deleteGalleryItem);

export default router;
