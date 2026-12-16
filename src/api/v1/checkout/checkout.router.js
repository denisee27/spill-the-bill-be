import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../../middleware/require-auth.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { h } from '../../shared/handler.js';

const perUser = (max, windowMs = 60_000) =>
  rateLimit({ windowMs, max, keyGenerator: (req) => `${req.baseUrl}-${req.user?.id ?? req.ip}`, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Too many requests, please slow down.' } });

export const makeCheckoutRouter = (container) => {
  const router = Router();
  const checkoutService = container.resolve('checkoutService');
  const paymentService = container.resolve('paymentService');
  const orderService = container.resolve('orderService');

  router.use(requireAuth);
  router.post('/quote', perUser(30), h((req) => checkoutService.quote(req.user.id, req.body)));
  router.post('/', perUser(10), h(async (req) => ({ status: 201, data: await checkoutService.create(req.user.id, req.body) })));
  router.get('/pending', h((req) => checkoutService.listPending(req.user.id)));
  router.get('/:id', validateUUIDParam('id'), h((req) => checkoutService.get(req.user.id, req.params.id)));
  router.post('/:id/pay', validateUUIDParam('id'), perUser(10), h((req) => paymentService.createSnapPayment(req.user.id, req.params.id)));
  router.post('/:id/sync', validateUUIDParam('id'), perUser(40), h((req) => paymentService.syncPayment(req.user.id, req.params.id)));
  router.post('/:id/cancel', validateUUIDParam('id'), h(async (req) => {
    const checkout = await checkoutService.get(req.user.id, req.params.id);
    if (!checkout.orders.length) return checkout;
    await orderService.buyerCancel(req.user.id, checkout.orders[0].id);
    return checkoutService.get(req.user.id, req.params.id);
  }));
  return router;
};
