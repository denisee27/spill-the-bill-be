import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { makeVoucherController } from './voucher.controller.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireAdmin } from '../../middleware/require-admin.js';
import { createVoucherSchema, updateVoucherSchema } from './voucher.validator.js';

const validateRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many voucher attempts, please try again later.' },
});

export const makeVoucherRouter = (container) => {
  const router = Router();
  const voucherService = container.resolve('voucherService');
  const { validateVoucher, listVouchers, createVoucher, updateVoucher, deleteVoucher, getUsage } =
    makeVoucherController({ voucherService });

  router.get('/validate', requireAuth, validateRateLimit, validateVoucher);

  router.get('/admin/all', requireAuth, requireAdmin, listVouchers);
  router.get('/admin/:id/usage', requireAuth, requireAdmin, getUsage);
  router.post('/admin', requireAuth, requireAdmin, validate(createVoucherSchema), createVoucher);
  router.patch('/admin/:id', requireAuth, requireAdmin, validate(updateVoucherSchema), updateVoucher);
  router.delete('/admin/:id', requireAuth, requireAdmin, deleteVoucher);

  return router;
};
