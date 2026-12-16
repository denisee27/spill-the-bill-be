import cron from 'node-cron';
import logger from '../infra/logger/index.js';

/**
 * In-process timers (single PM2 instance). Every job is idempotent — overlapping
 * runs or a restart mid-run never double-charge, double-refund or double-notify.
 */
export const startMarketplaceJobs = (container) => {
  const orderService = container.resolve('orderService');
  const offerService = container.resolve('offerService');
  const caseService = container.resolve('caseService');
  const mediaService = container.resolve('mediaService');
  const prisma = container.resolve('prisma');

  const running = new Set();
  const job = (name, schedule, fn) =>
    cron.schedule(
      schedule,
      async () => {
        if (running.has(name)) return; // previous run still busy
        running.add(name);
        try {
          const n = await fn();
          if (n) logger.info({ job: name, n }, 'Job processed items');
        } catch (err) {
          logger.error({ job: name, err: { message: err.message } }, 'Job failed');
        } finally {
          running.delete(name);
        }
      },
      { timezone: 'Asia/Jakarta' }
    );

  job('checkout-expiry', '* * * * *', () => orderService.runCheckoutExpiry());
  job('payment-reminders', '*/2 * * * *', () => orderService.runPaymentReminders());
  job('ship-deadlines', '*/5 * * * *', () => orderService.runShipDeadlines());
  job('auto-complete', '*/10 * * * *', () => orderService.runAutoComplete());
  job('offer-expiry', '*/10 * * * *', () => offerService.expireDue());
  job('case-deadlines', '*/10 * * * *', () => caseService.runDeadlines());
  job('tracking', '17 */2 * * *', () => orderService.runTrackingBatch());
  job('media-resume', '*/15 * * * *', () => mediaService.resumePending().then(() => 0));
  job('media-cleanup', '40 3 * * *', () => mediaService.cleanupOrphans());
  job('cache-cleanup', '50 3 * * *', async () => (await prisma.apiCache.deleteMany({ where: { expiresAt: { lt: new Date() } } })).count);

  // Pick up videos interrupted by a restart right away.
  mediaService.resumePending().catch(() => {});
  logger.info('Marketplace jobs scheduled');
};
