import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../../middleware/require-auth.js';
import { BadRequestError } from '../../../core/errors/http-errors.js';
import { MEDIA_LIMITS, MEDIA_TMP_DIR, IMAGE_MIME, VIDEO_MIME } from '../../../core/services/media.service.js';
import { h } from '../../shared/handler.js';

fs.mkdirSync(MEDIA_TMP_DIR, { recursive: true });

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MEDIA_LIMITS.maxImageBytes, files: MEDIA_LIMITS.maxImagesPerListing },
  fileFilter: (req, file, cb) => (IMAGE_MIME.includes(file.mimetype) ? cb(null, true) : cb(new BadRequestError('Photos must be JPG, PNG or WebP.'))),
});

// Videos stream to disk — never buffer 50 MB in memory.
const videoUpload = multer({
  storage: multer.diskStorage({
    destination: MEDIA_TMP_DIR,
    filename: (req, file, cb) => cb(null, `${uuidv4()}.src`),
  }),
  limits: { fileSize: MEDIA_LIMITS.maxVideoBytes, files: 1 },
  fileFilter: (req, file, cb) => (VIDEO_MIME.includes(file.mimetype) ? cb(null, true) : cb(new BadRequestError('Videos must be MP4, MOV or WebM.'))),
});

const multerErrors = (mw) => (req, res, next) =>
  mw(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const messages = {
        LIMIT_FILE_SIZE: req.path.includes('video') ? 'Videos must be 50 MB or smaller.' : 'Each photo must be 10 MB or smaller.',
        LIMIT_FILE_COUNT: `Up to ${MEDIA_LIMITS.maxImagesPerListing} photos at a time.`,
        LIMIT_UNEXPECTED_FILE: 'Unexpected file field.',
      };
      return next(new BadRequestError(messages[err.code] ?? `Upload error: ${err.message}`));
    }
    next(err);
  });

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  keyGenerator: (req) => `media-${req.user?.id ?? req.ip}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many uploads. Please try again in a while.' },
});

export const makeMediaRouter = (container) => {
  const router = Router();
  const mediaService = container.resolve('mediaService');

  router.use(requireAuth);
  router.get('/limits', h(async () => ({ ...MEDIA_LIMITS, videoAvailable: await mediaService.isVideoAvailable() })));
  router.post('/images', uploadLimiter, multerErrors(imageUpload.array('files', MEDIA_LIMITS.maxImagesPerListing)), h(async (req) => ({ status: 201, data: await mediaService.uploadImages(req.user.id, req.files) })));
  router.post('/video', uploadLimiter, multerErrors(videoUpload.single('file')), h(async (req) => ({ status: 202, data: await mediaService.uploadVideo(req.user.id, req.file) })));
  router.get('/:id', h((req) => mediaService.get(req.user.id, req.params.id)));
  router.delete('/:id', h((req) => mediaService.remove(req.user.id, req.params.id)));

  return router;
};
