import { Router } from 'express';
import { h } from '../../shared/handler.js';

export const makePaymentRouter = (container) => {
  const router = Router();
  const paymentService = container.resolve('paymentService');

  // Public: client key + snap.js URL are public by design. No secrets here.
  router.get('/config', h(() => paymentService.getPublicConfig()));
  // Public webhook — authenticated by SHA512 signature + server-side status re-check.
  // Midtrans retries on any non-2xx, so only answer 2xx once handled (invalid signatures get 403).
  router.post('/midtrans/notification', h((req) => paymentService.handleNotification(req.body)));
  return router;
};
