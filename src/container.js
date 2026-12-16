import { createContainer, asValue, asFunction } from 'awilix';

import prisma from './infra/db/prisma.js';
import logger from './infra/logger/index.js';
import { hashPassword, comparePassword } from './infra/security/bcrypt.js';
import { signToken, verifyToken } from './infra/security/jwt.js';
import { config } from './config/index.js';
import { makeMidtransClient } from './infra/payment/midtrans.js';
import { makeRealtimeHub } from './infra/realtime/hub.js';
import { makeFfmpeg } from './infra/media/ffmpeg.js';
import * as mailer from './infra/mailer/index.js';

// Repositories (legacy modules + payments)
import { makeUserRepository } from './core/repositories/user.repository.js';
import { makeProductRepository } from './core/repositories/product.repository.js';
import { makeVoucherRepository } from './core/repositories/voucher.repository.js';
import { makeMemberRepository } from './core/repositories/member.repository.js';
import { makePortfolioRepository } from './core/repositories/portfolio.repository.js';
import { makeEventRepository } from './core/repositories/event.repository.js';
import { makePaymentRepository } from './core/repositories/payment.repository.js';

// Services
import { makeAuthService } from './core/services/auth.service.js';
import { makeAccountService } from './core/services/account.service.js';
import { makeAddressService } from './core/services/address.service.js';
import { makeCategoryService } from './core/services/category.service.js';
import { makeSettingsService } from './core/services/settings.service.js';
import { makeNotificationService } from './core/services/notification.service.js';
import { makeMediaService } from './core/services/media.service.js';
import { makeListingService } from './core/services/listing.service.js';
import { makeOfferService } from './core/services/offer.service.js';
import { makeCartService } from './core/services/cart.service.js';
import { makeShippingService } from './core/services/shipping.service.js';
import { makeCheckoutService } from './core/services/checkout.service.js';
import { makePaymentService } from './core/services/payment.service.js';
import { makeOrderService } from './core/services/order.service.js';
import { makeCaseService } from './core/services/case.service.js';
import { makeReviewService } from './core/services/review.service.js';
import { makeWalletService } from './core/services/wallet.service.js';
import { makeAdminService } from './core/services/admin.service.js';
import { makeVoucherService } from './core/services/voucher.service.js';
import { makeMemberService } from './core/services/member.service.js';
import { makeWhatsappService } from './core/services/whatsapp.service.js';
import { makePortfolioService } from './core/services/portfolio.service.js';
import { makeEventService } from './core/services/event.service.js';

export const buildContainer = (overrides = {}) => {
  const container = createContainer({ injectionMode: 'PROXY' });

  if (!config.MIDTRANS_ENABLED) {
    logger.warn(`Midtrans gateway disabled (${config.MIDTRANS_DISABLED_REASON}) — checkout is unavailable`);
  }

  container.register({
    // Infrastructure
    config: asValue(config),
    prisma: asValue(prisma),
    logger: asValue(logger),
    hashPassword: asValue(hashPassword),
    comparePassword: asValue(comparePassword),
    signToken: asValue(signToken),
    verifyToken: asValue(verifyToken),
    mailer: asValue(mailer),
    realtime: asFunction(makeRealtimeHub).singleton(),
    ffmpeg: asValue(makeFfmpeg({ ffmpegPath: config.FFMPEG_PATH, ffprobePath: config.FFPROBE_PATH })),
    midtransGateway: asValue(
      makeMidtransClient({
        serverKey: config.MIDTRANS_SERVER_KEY,
        clientKey: config.MIDTRANS_CLIENT_KEY,
        isProduction: config.MIDTRANS_IS_PRODUCTION,
      })
    ),
    paymentConfig: asValue({
      enabled: config.MIDTRANS_ENABLED,
      serverKey: config.MIDTRANS_SERVER_KEY,
      enabledPayments: config.MIDTRANS_ENABLED_PAYMENTS.split(',').map((s) => s.trim()).filter(Boolean),
      frontendUrl: config.FRONTEND_URL.replace(/\/$/, ''),
      notificationUrl: config.MIDTRANS_NOTIFICATION_URL || null,
      expiryMinutes: config.PAYMENT_EXPIRY_MINUTES,
      adminEmail: config.ADMIN_EMAIL || config.SMTP_USER || null,
    }),

    // Repositories
    userRepository: asFunction(makeUserRepository).singleton(),
    productRepository: asFunction(makeProductRepository).singleton(),
    voucherRepository: asFunction(makeVoucherRepository).singleton(),
    memberRepository: asFunction(makeMemberRepository).singleton(),
    portfolioRepository: asFunction(makePortfolioRepository).singleton(),
    eventRepository: asFunction(makeEventRepository).singleton(),
    paymentRepository: asFunction(makePaymentRepository).singleton(),

    // Marketplace services
    authService: asFunction(makeAuthService).singleton(),
    accountService: asFunction(makeAccountService).singleton(),
    addressService: asFunction(makeAddressService).singleton(),
    categoryService: asFunction(makeCategoryService).singleton(),
    settingsService: asFunction(makeSettingsService).singleton(),
    notificationService: asFunction(makeNotificationService).singleton(),
    mediaService: asFunction(makeMediaService).singleton(),
    listingService: asFunction(makeListingService).singleton(),
    offerService: asFunction(makeOfferService).singleton(),
    cartService: asFunction(makeCartService).singleton(),
    shippingService: asFunction(makeShippingService).singleton(),
    checkoutService: asFunction(makeCheckoutService).singleton(),
    paymentService: asFunction(makePaymentService).singleton(),
    orderService: asFunction(makeOrderService).singleton(),
    caseService: asFunction(makeCaseService).singleton(),
    reviewService: asFunction(makeReviewService).singleton(),
    walletService: asFunction(makeWalletService).singleton(),
    adminService: asFunction(makeAdminService).singleton(),

    // Legacy (feature-flagged) services
    voucherService: asFunction(makeVoucherService).singleton(),
    memberService: asFunction(makeMemberService).singleton(),
    whatsappService: asFunction(makeWhatsappService).singleton(),
    portfolioService: asFunction(makePortfolioService).singleton(),
    eventService: asFunction(makeEventService).singleton(),
  });

  // Tests swap infrastructure (mailer, gateway, shipping, ffmpeg…) here.
  for (const [name, value] of Object.entries(overrides)) container.register(name, asValue(value));

  return container;
};
