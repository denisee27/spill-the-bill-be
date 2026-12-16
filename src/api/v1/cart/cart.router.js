import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { h } from '../../shared/handler.js';

export const makeCartRouter = (container) => {
  const router = Router();
  const cartService = container.resolve('cartService');

  router.use(requireAuth);
  router.get('/', h((req) => cartService.get(req.user.id)));
  router.get('/count', h(async (req) => ({ data: { count: await cartService.count(req.user.id) } })));
  router.post('/items', h((req) => cartService.add(req.user.id, req.body?.productId, req.body?.quantity)));
  router.patch('/items/:id', h((req) => cartService.update(req.user.id, req.params.id, req.body?.quantity)));
  router.delete('/items/:id', h((req) => cartService.remove(req.user.id, req.params.id)));
  return router;
};
