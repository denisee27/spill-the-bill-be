import express from 'express';
import { createServer } from 'http';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import pinoHttp from 'pino-http';

import { resolve } from 'path';
import { config } from './config/index.js';
import logger from './infra/logger/index.js';
import { buildContainer } from './container.js';
import { errorHandler } from './api/middleware/error-handler.js';

// Routers
import { makeAuthRouter } from './api/v1/auth/auth.router.js';
import { makeAccountRouter } from './api/v1/account/account.router.js';
import { makeProfileRouter } from './api/v1/profiles/profile.router.js';
import { makeAddressRouter } from './api/v1/addresses/address.router.js';
import { makeCategoryRouter } from './api/v1/categories/category.router.js';
import { makeProductRouter } from './api/v1/products/product.router.js';
import { makeMediaRouter } from './api/v1/media/media.router.js';
import { makeAttachmentRouter } from './api/v1/attachments/attachment.router.js';
import { makeFavoriteRouter } from './api/v1/favorites/favorite.router.js';
import { makeCartRouter } from './api/v1/cart/cart.router.js';
import { makeCheckoutRouter } from './api/v1/checkout/checkout.router.js';
import { makePaymentRouter } from './api/v1/payments/payment.router.js';
import { makeOrderRouter } from './api/v1/orders/order.router.js';
import { makeOfferRouter } from './api/v1/offers/offer.router.js';
import { makeCaseRouter } from './api/v1/cases/case.router.js';
import { makeWalletRouter } from './api/v1/wallet/wallet.router.js';
import { makeNotificationRouter } from './api/v1/notifications/notification.router.js';
import { makeConfigRouter } from './api/v1/config/config.router.js';
import { makeAdminRouter } from './api/v1/admin/admin.router.js';
import { makeShippingRouter } from './api/v1/shipping/shipping.router.js';
import { makeRegionRouter } from './api/v1/regions/region.router.js';
import { makeUploadRouter } from './api/v1/upload/upload.router.js';
import { makeWhatsappRouter } from './api/v1/whatsapp/whatsapp.router.js';
import { makePortfolioRouter } from './api/v1/portfolio/portfolio.router.js';
import { makeEventRouter } from './api/v1/events/event.router.js';
import { makeMemberRouter } from './api/v1/members/member.router.js';
import { makeVoucherRouter } from './api/v1/vouchers/voucher.router.js';

// Jobs
import { startMarketplaceJobs } from './jobs/marketplace.jobs.js';
import { startMemberRenewalJob } from './jobs/member-renewal.job.js';

const app = express();

// Build DI container
const container = buildContainer();

// Middleware stack (in order)
app.use(helmet());
const allowedOrigins = config.CORS_ORIGIN.split(',').map((o) => o.trim());
app.use(
  cors({
    origin: (origin, callback) => {
      // allow requests with no origin (mobile, curl, same-origin)
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      callback(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
// Public media (listing photos, avatars, case evidence). helmet() sends
// Cross-Origin-Resource-Policy: same-origin, which makes browsers refuse these images when the
// frontend runs on another origin (localhost:5173 → :3001, or spill-the-bill.com → api.…).
// File names are random UUIDs that never change, so they can be cached for a long time.
app.use(
  '/uploads',
  express.static(resolve(config.UPLOAD_DIR), {
    maxAge: '30d',
    immutable: true,
    setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
  })
);
app.use(
  pinoHttp({
    logger,
    customLogLevel: (req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
  })
);

// Rate limiter — skip in development
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // Generous: many Indonesian mobile users share one carrier IP (CGNAT).
  max: config.NODE_ENV === 'production' ? config.RATE_LIMIT_PER_15MIN : 0,
  // Midtrans webhooks all come from a few gateway IPs — never throttle them.
  skip: (req) => config.NODE_ENV !== 'production' || req.path === '/v1/payments/midtrans/notification',
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests, please try again later.' },
});
app.use('/api/', limiter);

// Routes
app.use('/api/v1/config', makeConfigRouter(container));
app.use('/api/v1/auth', makeAuthRouter(container));
app.use('/api/v1/me', makeAccountRouter(container));
app.use('/api/v1/profiles', makeProfileRouter(container));
app.use('/api/v1/addresses', makeAddressRouter(container));
app.use('/api/v1/categories', makeCategoryRouter(container));
app.use('/api/v1/products', makeProductRouter(container));
app.use('/api/v1/media', makeMediaRouter(container));
app.use('/api/v1/attachments', makeAttachmentRouter());
app.use('/api/v1/favorites', makeFavoriteRouter(container));
app.use('/api/v1/cart', makeCartRouter(container));
app.use('/api/v1/checkout', makeCheckoutRouter(container));
app.use('/api/v1/payments', makePaymentRouter(container));
app.use('/api/v1/orders', makeOrderRouter(container));
app.use('/api/v1/offers', makeOfferRouter(container));
app.use('/api/v1/cases', makeCaseRouter(container));
app.use('/api/v1/wallet', makeWalletRouter(container));
app.use('/api/v1/notifications', makeNotificationRouter(container));
app.use('/api/v1/admin', makeAdminRouter(container));
app.use('/api/v1/shipping', makeShippingRouter(container));
app.use('/api/v1/regions', makeRegionRouter(container));
app.use('/api/v1/upload', makeUploadRouter());
app.use('/api/v1/whatsapp', makeWhatsappRouter(container));
app.use('/api/v1/portfolio', makePortfolioRouter(container));
// Legacy modules — off unless their feature flag is set.
if (config.FEATURE_JASTIP) app.use('/api/v1/events', makeEventRouter(container));
if (config.FEATURE_MEMBERSHIP) app.use('/api/v1/members', makeMemberRouter(container));
if (config.FEATURE_VOUCHERS) app.use('/api/v1/vouchers', makeVoucherRouter(container));

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ success: true, data: { status: 'ok', timestamp: new Date().toISOString() } });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ success: false, error: `Route ${req.method} ${req.path} not found` });
});

// Global error handler
app.use(errorHandler);

// On VPS / local: start the HTTP + realtime server and the jobs.
// On Vercel serverless only the app is exported (no websockets, no cron).
if (!process.env.VERCEL && process.env.NODE_ENV !== 'test' && !process.env.NO_LISTEN) {
  const httpServer = createServer(app);
  container.resolve('realtime').attach(httpServer, { corsOrigins: allowedOrigins, verifyToken: container.resolve('verifyToken') });
  if (config.JOBS_ENABLED) {
    startMarketplaceJobs(container);
    if (config.FEATURE_MEMBERSHIP) startMemberRenewalJob(container);
  }
  httpServer.listen(config.PORT, () => {
    logger.info(`Spill the Bill API running on port ${config.PORT} (${config.NODE_ENV})`);
  });
}

export { container };
export default app;
