import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { h } from '../../shared/handler.js';

export const makeNotificationRouter = (container) => {
  const router = Router();
  const notificationService = container.resolve('notificationService');

  router.use(requireAuth);
  router.get('/', h((req) => notificationService.list(req.user.id, req.query)));
  router.get('/unread-count', h(async (req) => ({ data: { count: await notificationService.unreadCount(req.user.id) } })));
  router.post('/read', h((req) => notificationService.markRead(req.user.id, Array.isArray(req.body?.ids) ? req.body.ids : null)));
  return router;
};
