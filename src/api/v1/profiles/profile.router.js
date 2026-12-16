import { Router } from 'express';
import { h } from '../../shared/handler.js';

export const makeProfileRouter = (container) => {
  const router = Router();
  const accountService = container.resolve('accountService');
  const reviewService = container.resolve('reviewService');

  router.get('/:username', h((req) => accountService.publicProfile(req.params.username)));
  router.get('/:username/reviews', h((req) => reviewService.forSeller(req.params.username, req.query)));
  return router;
};
