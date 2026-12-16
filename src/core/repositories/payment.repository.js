import { addBusinessDays } from '../domain/time.js';
import { SHIP_DEADLINE_BUSINESS_DAYS } from '../domain/order-state.js';

const REFUND_STATUSES = ['REFUNDED', 'PARTIALLY_REFUNDED'];
// An attempt row without a Snap token older than this is treated as abandoned
// (the Midtrans call crashed or timed out) and may be replaced.
const IN_FLIGHT_WINDOW_MS = 30_000;

export const makePaymentRepository = ({ prisma }) => {
  /**
   * Lock the checkout row and either reuse the live attempt or reserve a new one.
   * The row lock serialises concurrent "Pay" clicks, so a buyer never ends up
   * with two payable Snap transactions for the same checkout.
   */
  const reserveAttempt = async ({ checkoutId, provider, providerOrderId, amount, expiresAt }) =>
    prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Checkout" WHERE id = ${checkoutId} FOR UPDATE`;

      const existing = await tx.paymentTransaction.findFirst({
        where: { checkoutId, provider, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
      });

      if (existing?.snapToken) return { reused: existing };
      if (existing) {
        if (Date.now() - existing.createdAt.getTime() < IN_FLIGHT_WINDOW_MS) return { inProgress: true };
        await tx.paymentTransaction.update({ where: { id: existing.id }, data: { status: 'FAILED', providerStatus: 'abandoned' } });
      }

      const created = await tx.paymentTransaction.create({
        data: { checkoutId, provider, providerOrderId, amount, expiresAt, status: 'PENDING' },
      });
      return { created };
    });

  const attachSnapToken = (id, { snapToken, redirectUrl }) =>
    prisma.paymentTransaction.update({ where: { id }, data: { snapToken, redirectUrl } });

  const markAttemptFailed = (id, providerStatus) =>
    prisma.paymentTransaction.update({ where: { id }, data: { status: 'FAILED', providerStatus } });

  const findByProviderOrderId = (providerOrderId) => prisma.paymentTransaction.findUnique({ where: { providerOrderId } });

  const findPendingByCheckoutId = (checkoutId, provider) =>
    prisma.paymentTransaction.findMany({ where: { checkoutId, provider, status: 'PENDING' }, orderBy: { createdAt: 'desc' } });

  /**
   * Apply a verified gateway status. Idempotent: the PAID transition is claimed
   * with a conditional update, so duplicate webhooks or a webhook racing a
   * manual sync only take effect once.
   *
   * When paid:
   *  - checkout still payable → checkout + all its orders become PAID, the
   *    seller's 2-business-day ship deadline starts, deals are consumed and the
   *    items leave the buyer's bag;
   *  - otherwise (expired/cancelled/already paid) → the money is credited to
   *    the buyer's refund balance.
   */
  const applyStatus = async ({ paymentTx, status, providerStatus, paymentType, raw, holidays = [] }) =>
    prisma.$transaction(async (tx) => {
      const common = { providerStatus, paymentType: paymentType ?? undefined, lastNotification: raw };

      if (status !== 'PAID') {
        const where = REFUND_STATUSES.includes(status) ? { id: paymentTx.id } : { id: paymentTx.id, status: { not: 'PAID' } };
        const { count } = await tx.paymentTransaction.updateMany({ where, data: { ...common, status } });
        return { changed: count > 0, checkoutPaid: false, latePayment: false };
      }

      const paidAt = new Date();
      const claimed = await tx.paymentTransaction.updateMany({
        where: { id: paymentTx.id, status: { not: 'PAID' } },
        data: { ...common, status: 'PAID', paidAt },
      });
      if (claimed.count === 0) return { changed: false, checkoutPaid: false, latePayment: false };

      const won = await tx.checkout.updateMany({
        where: { id: paymentTx.checkoutId, status: 'PENDING_PAYMENT' },
        data: { status: 'PAID', paidAt },
      });

      if (won.count === 1) {
        const checkout = await tx.checkout.findUnique({ where: { id: paymentTx.checkoutId }, include: { orders: { include: { items: true } } } });
        const shipDeadline = addBusinessDays(paidAt, SHIP_DEADLINE_BUSINESS_DAYS, holidays);
        const method = paymentType ? paymentType.toUpperCase() : 'online payment';
        for (const order of checkout.orders) {
          await tx.order.update({ where: { id: order.id }, data: { status: 'PAID', paidAt, shipDeadline } });
          await tx.orderStatusHistory.create({ data: { orderId: order.id, status: 'PAID', actor: 'SYSTEM', notes: `Paid with ${method} via Midtrans` } });
        }
        const items = checkout.orders.flatMap((o) => o.items);
        const offerIds = items.map((i) => i.offerId).filter(Boolean);
        if (offerIds.length) {
          await tx.offer.updateMany({ where: { id: { in: offerIds }, status: 'ACCEPTED' }, data: { status: 'COMPLETED', closedAt: paidAt, closeReason: 'Paid' } });
          await tx.offerEvent.createMany({ data: offerIds.map((offerId) => ({ offerId, actor: 'SYSTEM', action: 'PAID' })) });
        }
        const cart = await tx.cart.findUnique({ where: { userId: checkout.buyerId }, select: { id: true } });
        if (cart) await tx.cartItem.deleteMany({ where: { cartId: cart.id, productId: { in: items.map((i) => i.productId).filter(Boolean) } } });
        return { changed: true, checkoutPaid: true, latePayment: false, checkout };
      }

      // Paid but no longer payable: refund the full amount to the buyer's refund balance.
      const checkout = await tx.checkout.findUnique({ where: { id: paymentTx.checkoutId }, select: { id: true, buyerId: true, status: true } });
      await tx.walletTransaction.create({
        data: {
          userId: checkout.buyerId,
          bucket: 'REFUND',
          type: 'REFUND_CREDIT',
          amount: paymentTx.amount,
          note: `Payment ${paymentTx.providerOrderId} arrived after the checkout was ${checkout.status.toLowerCase()}`,
          idempotencyKey: `late-payment:${paymentTx.id}`,
        },
      });
      return { changed: true, checkoutPaid: false, latePayment: true, previousStatus: checkout.status, buyerId: checkout.buyerId };
    });

  return { reserveAttempt, attachSnapToken, markAttemptFailed, findByProviderOrderId, findPendingByCheckoutId, applyStatus };
};
