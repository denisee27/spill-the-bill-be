import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../../middleware/require-auth.js';
import { h } from '../../shared/handler.js';

const withdrawLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, keyGenerator: (req) => `wd-${req.user?.id ?? req.ip}`, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Too many withdrawal requests. Please try again later.' } });

export const makeWalletRouter = (container) => {
  const router = Router();
  const walletService = container.resolve('walletService');

  router.use(requireAuth);
  router.get('/', h((req) => walletService.summary(req.user.id)));
  router.get('/ledger', h((req) => walletService.ledger(req.user.id, req.query)));
  router.get('/withdrawals', h((req) => walletService.listWithdrawals(req.user.id)));
  router.post('/withdrawals', withdrawLimiter, h(async (req) => ({ status: 201, data: await walletService.requestWithdrawal(req.user.id, req.body ?? {}) })));
  return router;
};
