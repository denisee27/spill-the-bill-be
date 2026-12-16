import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { h } from '../../shared/handler.js';

export const makeCaseRouter = (container) => {
  const router = Router();
  const caseService = container.resolve('caseService');

  router.use(requireAuth);
  router.get('/', h((req) => caseService.listMine(req.user.id)));
  router.get('/reasons', h(() => ({ cancel: caseService.CANCEL_REASONS, return: caseService.RETURN_REASONS })));
  router.use('/:id', validateUUIDParam('id'));
  router.get('/:id', h((req) => caseService.get(req.user, req.params.id)));
  router.post('/:id/messages', h((req) => caseService.postMessage(req.user, req.params.id, req.body ?? {})));
  router.post('/:id/decision', h((req) => caseService.sellerDecide(req.user.id, req.params.id, req.body ?? {})));
  router.post('/:id/withdraw', h((req) => caseService.withdraw(req.user.id, req.params.id)));
  router.post('/:id/return-shipment', h((req) => caseService.shipReturn(req.user.id, req.params.id, req.body ?? {})));
  router.post('/:id/return-received', h((req) => caseService.sellerReturnReceived(req.user.id, req.params.id, req.body ?? {})));
  return router;
};
