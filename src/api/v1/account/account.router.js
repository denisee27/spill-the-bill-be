import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../../middleware/require-auth.js';
import { BadRequestError } from '../../../core/errors/http-errors.js';
import { saveFile } from '../../../infra/storage/index.js';
import { h } from '../../shared/handler.js';

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) ? cb(null, true) : cb(new BadRequestError('Use a JPG, PNG or WebP photo.'))),
});

export const makeAccountRouter = (container) => {
  const router = Router();
  const accountService = container.resolve('accountService');

  router.use(requireAuth);
  router.patch('/profile', h((req) => accountService.updateProfile(req.user.id, req.body)));
  router.post(
    '/avatar',
    (req, res, next) => avatarUpload.single('file')(req, res, (err) => (err instanceof multer.MulterError ? next(new BadRequestError('Photos must be 5 MB or smaller.')) : next(err))),
    h(async (req) => {
      if (!req.file) throw new BadRequestError('Choose a photo.');
      let buffer;
      try {
        buffer = await sharp(req.file.buffer).rotate().resize(400, 400, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
      } catch {
        throw new BadRequestError('This photo could not be read.');
      }
      const avatarUrl = await saveFile(buffer, `avatars/${uuidv4()}.webp`, 'image/webp');
      return accountService.updateProfile(req.user.id, { avatarUrl });
    })
  );
  router.get('/seller', h((req) => accountService.sellerStatus(req.user.id)));
  router.post('/seller/activate', h((req) => accountService.activateSeller(req.user.id, req.body ?? {})));
  router.put('/payout-account', h((req) => accountService.savePayoutAccount(req.user.id, req.body)));
  router.put('/couriers', h(async (req) => ({ data: { shippingCouriers: await accountService.setCouriers(req.user.id, req.body?.couriers) } })));

  return router;
};
