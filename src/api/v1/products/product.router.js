import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth, optionalAuth } from '../../middleware/require-auth.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { h } from '../../shared/handler.js';

const viewRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 1,
  keyGenerator: (req) => `view-${req.ip}-${req.params.id}`,
  standardHeaders: false,
  legacyHeaders: false,
  handler: (req, res) => res.json({ success: true, data: null }),
});

const writeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `listing-${req.user?.id ?? req.ip}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'You are saving listings too quickly. Please wait a while.' },
});

/** Listings. Public browse + detail; sellers manage their own. */
export const makeProductRouter = (container) => {
  const router = Router();
  const listingService = container.resolve('listingService');
  const reviewService = container.resolve('reviewService');

  router.get('/', h((req) => listingService.browse(req.query)));
  router.get('/suggestions', h((req) => listingService.suggestions(req.query.q)));
  router.get('/mine', requireAuth, h((req) => listingService.myListings(req.user.id, req.query)));
  router.post('/', requireAuth, writeLimiter, h(async (req) => ({ status: 201, data: await listingService.create(req.user.id, req.body) })));
  router.post('/:id/view', validateUUIDParam('id'), viewRateLimit, h(async (req) => { await listingService.incrementView(req.params.id); return null; }));
  router.post('/:id/report', requireAuth, validateUUIDParam('id'), h((req) => listingService.report(req.user.id, req.params.id, req.body ?? {})));
  router.get('/:id/reviews', validateUUIDParam('id'), h((req) => reviewService.forProduct(req.params.id, req.query)));
  router.patch('/:id/status', requireAuth, validateUUIDParam('id'), h((req) => listingService.setStatus(req.user.id, req.params.id, req.body?.status)));
  router.patch('/:id', requireAuth, writeLimiter, validateUUIDParam('id'), h((req) => listingService.update(req.user.id, req.params.id, req.body)));
  router.delete('/:id', requireAuth, validateUUIDParam('id'), h((req) => listingService.remove(req.user.id, req.params.id)));
  router.get('/:idOrSlug', optionalAuth, h((req) => listingService.detail(req.params.idOrSlug, req.user?.id ?? null)));

  return router;
};
