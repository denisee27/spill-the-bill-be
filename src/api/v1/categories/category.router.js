import { Router } from 'express';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireAdmin } from '../../middleware/require-admin.js';
import { createCategorySchema, updateCategorySchema } from './category.validator.js';
import { h } from '../../shared/handler.js';

export const makeCategoryRouter = (container) => {
  const router = Router();
  const categoryService = container.resolve('categoryService');

  router.get('/', h(() => categoryService.tree()));
  router.get('/admin', requireAuth, requireAdmin, h(() => categoryService.tree({ includeInactive: true })));
  router.post('/', requireAuth, requireAdmin, validate(createCategorySchema), h(async (req) => ({ status: 201, data: await categoryService.create(req.body) })));
  router.patch('/:id', requireAuth, requireAdmin, validate(updateCategorySchema), h((req) => categoryService.update(req.params.id, req.body)));
  router.delete('/:id', requireAuth, requireAdmin, h((req) => categoryService.remove(req.params.id)));

  return router;
};
