import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireAdmin } from '../../middleware/require-admin.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { BadRequestError } from '../../../core/errors/http-errors.js';
import { saveFile } from '../../../infra/storage/index.js';
import { h } from '../../shared/handler.js';

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) ? cb(null, true) : cb(new BadRequestError('Upload the receipt as a JPG, PNG or WebP image.'))),
});

/** Superadmin (role ADMIN): monitoring, moderation, cases, withdrawals, settings. */
export const makeAdminRouter = (container) => {
  const router = Router();
  const adminService = container.resolve('adminService');
  const orderService = container.resolve('orderService');
  const caseService = container.resolve('caseService');
  const walletService = container.resolve('walletService');
  const settingsService = container.resolve('settingsService');
  const categoryService = container.resolve('categoryService');

  router.use(requireAuth, requireAdmin);

  router.get('/metrics', h((req) => adminService.metrics(req.query)));
  router.get('/traffic', h((req) => adminService.traffic(req.query)));
  router.get('/transactions', h((req) => adminService.transactions(req.query)));

  router.get('/users', h((req) => adminService.listUsers(req.query)));
  router.get('/users/:id', validateUUIDParam('id'), h((req) => adminService.userDetail(req.params.id)));
  router.post('/users/:id/suspend', validateUUIDParam('id'), h((req) => adminService.setSuspended(req.user.id, req.params.id, { suspended: true, reason: req.body?.reason })));
  router.post('/users/:id/unsuspend', validateUUIDParam('id'), h((req) => adminService.setSuspended(req.user.id, req.params.id, { suspended: false })));

  router.get('/listings', h((req) => adminService.listListings(req.query)));
  router.post('/listings/:id/remove', validateUUIDParam('id'), h((req) => adminService.takeDown(req.params.id, req.body ?? {})));
  router.post('/listings/:id/restore', validateUUIDParam('id'), h((req) => adminService.restore(req.params.id)));
  router.post('/listings/:id/dismiss-reports', validateUUIDParam('id'), h((req) => adminService.dismissReports(req.params.id)));

  router.get('/orders', h((req) => orderService.adminList(req.query)));
  router.get('/orders/:id', validateUUIDParam('id'), h((req) => orderService.adminGet(req.params.id)));

  router.get('/cases', h((req) => caseService.adminList(req.query)));
  router.get('/cases/:id', validateUUIDParam('id'), h((req) => caseService.get(req.user, req.params.id)));
  router.post('/cases/:id/messages', validateUUIDParam('id'), h((req) => caseService.postMessage(req.user, req.params.id, req.body ?? {})));
  router.post('/cases/:id/resolve', validateUUIDParam('id'), h((req) => caseService.adminResolve(req.user.id, req.params.id, req.body ?? {})));

  router.get('/withdrawals', h((req) => walletService.adminList(req.query)));
  router.get('/withdrawals/:id', validateUUIDParam('id'), h((req) => walletService.getWithdrawal(req.params.id)));
  router.post(
    '/withdrawals/:id/paid',
    validateUUIDParam('id'),
    (req, res, next) => proofUpload.single('proof')(req, res, (err) => (err instanceof multer.MulterError ? next(new BadRequestError('The receipt must be 10 MB or smaller.')) : next(err))),
    h(async (req) => {
      if (!req.file) throw new BadRequestError('Upload the transfer receipt.');
      const buffer = await sharp(req.file.buffer).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
      const proofUrl = await saveFile(buffer, `withdrawals/${uuidv4()}.webp`, 'image/webp');
      return walletService.markPaid(req.user.id, req.params.id, { proofUrl });
    })
  );
  router.post('/withdrawals/:id/reject', validateUUIDParam('id'), h((req) => walletService.reject(req.user.id, req.params.id, req.body ?? {})));

  router.get('/settings', h(async () => ({ ...(await settingsService.get()), availableCouriers: (await import('../../../core/services/settings.service.js')).SUPPORTED_COURIERS })));
  router.put('/settings', h((req) => settingsService.update(req.body ?? {})));
  router.get('/categories', h(() => categoryService.tree({ includeInactive: true })));

  return router;
};
