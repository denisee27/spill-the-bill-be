import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../../middleware/require-auth.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { h } from '../../shared/handler.js';

const offerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 40, keyGenerator: (req) => `offers-${req.user?.id ?? req.ip}`, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'You are making offers too quickly. Please wait a while.' } });

export const makeOfferRouter = (container) => {
  const router = Router();
  const offerService = container.resolve('offerService');

  router.use(requireAuth);
  router.get('/', h((req) => offerService.list(req.user.id, req.query)));
  router.post('/', offerLimiter, h(async (req) => ({ status: 201, data: await offerService.create(req.user.id, req.body?.productId, req.body?.amount) })));
  router.get('/:id', validateUUIDParam('id'), h((req) => offerService.get(req.user.id, req.params.id)));
  router.post('/:id/respond', validateUUIDParam('id'), h((req) => offerService.respond(req.user.id, req.params.id, req.body?.action, req.body?.amount)));
  return router;
};
