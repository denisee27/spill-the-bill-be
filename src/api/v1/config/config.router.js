import { Router } from 'express';
import { h } from '../../shared/handler.js';
import { MEDIA_LIMITS } from '../../../core/services/media.service.js';
import { CONDITIONS, CONDITION_LABEL } from '../../../core/services/listing.service.js';
import { PACKAGE_PRESETS } from '../../../core/domain/shipping.js';
import { OFFER_TTL_DAYS, MAX_COUNTERS, REJECT_LIMIT, OFFER_MIN_RATIO, OFFER_MAX_DISCOUNT_PERCENT } from '../../../core/domain/offer-rules.js';

/** Public, cacheable app configuration for the frontend. No secrets. */
export const makeConfigRouter = (container) => {
  const router = Router();
  const settingsService = container.resolve('settingsService');
  const appConfig = container.resolve('config');
  const paymentConfig = container.resolve('paymentConfig');

  router.get('/', h(async () => {
    const s = await settingsService.get();
    return {
      features: { jastip: appConfig.FEATURE_JASTIP, membership: appConfig.FEATURE_MEMBERSHIP, vouchers: appConfig.FEATURE_VOUCHERS },
      paymentsEnabled: paymentConfig.enabled,
      paymentExpiryMinutes: paymentConfig.expiryMinutes,
      commissionPercent: s.commissionPercent,
      withdrawalFee: s.withdrawalFee,
      minWithdrawal: s.minWithdrawal,
      couriers: await settingsService.couriers(),
      conditions: CONDITIONS.map((c) => ({ value: c, label: CONDITION_LABEL[c] })),
      packagePresets: PACKAGE_PRESETS,
      media: MEDIA_LIMITS,
      offers: { ttlDays: OFFER_TTL_DAYS, maxCounters: MAX_COUNTERS, rejectLimit: REJECT_LIMIT, minRatio: OFFER_MIN_RATIO, maxDiscountPercent: OFFER_MAX_DISCOUNT_PERCENT },
    };
  }));
  return router;
};
