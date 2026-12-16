import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { h } from '../../shared/handler.js';

export const makeOrderRouter = (container) => {
  const router = Router();
  const orderService = container.resolve('orderService');
  const caseService = container.resolve('caseService');
  const reviewService = container.resolve('reviewService');

  router.use(requireAuth);
  router.get('/', h((req) => orderService.list(req.user.id, req.query)));
  router.use('/:id', validateUUIDParam('id'));
  router.get('/:id', h((req) => orderService.get(req.user.id, req.params.id)));
  router.get('/:id/tracking', h((req) => orderService.tracking(req.user.id, req.params.id)));
  router.get('/:id/label', h((req) => orderService.label(req.user.id, req.params.id)));
  router.post('/:id/accept', h((req) => orderService.accept(req.user.id, req.params.id)));
  router.post('/:id/ship', h((req) => orderService.ship(req.user.id, req.params.id, req.body ?? {})));
  router.post('/:id/confirm', h((req) => orderService.confirmReceived(req.user.id, req.params.id)));
  router.post('/:id/extend', h((req) => orderService.extend(req.user.id, req.params.id)));
  router.post('/:id/cancel', h(async (req) => {
    const order = await orderService.get(req.user.id, req.params.id);
    return order.role === 'SELLER'
      ? orderService.sellerCancel(req.user.id, req.params.id, req.body ?? {})
      : orderService.buyerCancel(req.user.id, req.params.id, req.body ?? {});
  }));
  router.post('/:id/cases', h(async (req) => ({ status: 201, data: await caseService.open(req.user.id, req.params.id, req.body ?? {}) })));
  router.post('/:id/review', h(async (req) => ({ status: 201, data: await reviewService.submit(req.user.id, req.params.id, req.body ?? {}) })));
  return router;
};
