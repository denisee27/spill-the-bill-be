import { Router } from 'express';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import multer from 'multer';
import sharp from 'sharp';
import { rateLimit } from 'express-rate-limit';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../../middleware/require-auth.js';
import { BadRequestError } from '../../../core/errors/http-errors.js';
import { saveFile } from '../../../infra/storage/index.js';
import { h } from '../../shared/handler.js';

// Evidence for cases (photos + unboxing videos, stored as uploaded) and review photos.
const TMP = path.join(os.tmpdir(), 'stb-attachments');
await fs.mkdir(TMP, { recursive: true });

const IMAGE = ['image/jpeg', 'image/png', 'image/webp'];
const VIDEO = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };

const upload = multer({
  storage: multer.diskStorage({ destination: TMP, filename: (req, file, cb) => cb(null, `${uuidv4()}.tmp`) }),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (IMAGE.includes(file.mimetype) || VIDEO[file.mimetype] ? cb(null, true) : cb(new BadRequestError('Use a JPG, PNG or WebP photo, or an MP4/MOV/WebM video.'))),
});

const limiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 60, keyGenerator: (req) => `att-${req.user?.id ?? req.ip}`, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Too many uploads. Please try again later.' } });

export const makeAttachmentRouter = () => {
  const router = Router();
  router.post(
    '/',
    requireAuth,
    limiter,
    (req, res, next) => upload.single('file')(req, res, (err) => (err instanceof multer.MulterError ? next(new BadRequestError(err.code === 'LIMIT_FILE_SIZE' ? 'Files must be 50 MB or smaller.' : err.message)) : next(err))),
    h(async (req) => {
      const file = req.file;
      if (!file) throw new BadRequestError('Choose a file.');
      const purpose = req.query.purpose === 'review' ? 'reviews' : 'cases';
      try {
        if (IMAGE.includes(file.mimetype)) {
          if (file.size > 10 * 1024 * 1024) throw new BadRequestError('Photos must be 10 MB or smaller.');
          let buffer;
          try {
            buffer = await sharp(file.path).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
          } catch {
            throw new BadRequestError('This photo could not be read.');
          }
          const url = await saveFile(buffer, `${purpose}/${uuidv4()}.webp`, 'image/webp');
          return { status: 201, data: { url, type: 'IMAGE' } };
        }
        if (purpose === 'reviews') throw new BadRequestError('Reviews accept photos only.');
        const ext = VIDEO[file.mimetype];
        const url = await saveFile(await fs.readFile(file.path), `${purpose}/${uuidv4()}.${ext}`, file.mimetype);
        return { status: 201, data: { url, type: 'VIDEO' } };
      } finally {
        await fs.unlink(file.path).catch(() => {});
      }
    })
  );
  return router;
};
