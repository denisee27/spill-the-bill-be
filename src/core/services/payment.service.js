import { z } from 'zod';
import { formatRupiah } from '../domain/money.js';
import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import {
  buildSnapPayload,
  isValidSignature,
  mapTransactionStatus,
  parseGrossAmount,
  PAYMENT_STATUS,
} from '../../infra/payment/midtrans.js';

const PROVIDER = 'MIDTRANS';
// Refuse to open a payment that would expire before the customer can realistically pay.
const MIN_REMAINING_MS = 60_000;

const notificationSchema = z
  .object({
    order_id: z.string().min(1).max(64),
    status_code: z.string().min(1).max(8),
    gross_amount: z.string().min(1).max(32),
    signature_key: z.string().min(1).max(256),
    transaction_status: z.string().min(1).max(32),
  })
  .passthrough();

// Only these fields are persisted from Midtrans responses (no signature, no unexpected PII).
const STORED_STATUS_FIELDS = [
  'transaction_id',
  'order_id',
  'status_code',
  'transaction_status',
  'fraud_status',
  'payment_type',
  'gross_amount',
  'currency',
  'transaction_time',
  'settlement_time',
  'expiry_time',
  'issuer',
  'acquirer',
];
const pickStoredFields = (status) =>
  Object.fromEntries(STORED_STATUS_FIELDS.filter((k) => status[k] !== undefined).map((k) => [k, status[k]]));

export const makePaymentService = ({ prisma, paymentRepository, midtransGateway, paymentConfig, settingsService, notificationService, offerService, logger }) => {
  const assertEnabled = () => {
    if (!paymentConfig.enabled) throw new AppError('Payments are temporarily unavailable. Please try again later.', 503);
  };

  const getPublicConfig = () => ({
    enabled: paymentConfig.enabled,
    provider: PROVIDER,
    clientKey: paymentConfig.enabled ? midtransGateway.clientKey : null,
    snapJsUrl: paymentConfig.enabled ? midtransGateway.snapJsUrl : null,
    isProduction: paymentConfig.enabled ? midtransGateway.isProduction : false,
  });

  const loadOwnedCheckout = async (userId, checkoutId) => {
    const checkout = await prisma.checkout.findUnique({
      where: { id: checkoutId },
      include: { buyer: { select: { name: true, email: true, phone: true } }, orders: { include: { items: true } } },
    });
    if (!checkout) throw new NotFoundError('Checkout not found');
    if (checkout.buyerId !== userId) throw new ForbiddenError('Access denied');
    return checkout;
  };

  const toSnapResponse = (attempt) => ({
    token: attempt.snapToken,
    redirectUrl: attempt.redirectUrl,
    expiresAt: attempt.expiresAt,
    clientKey: midtransGateway.clientKey,
    snapJsUrl: midtransGateway.snapJsUrl,
  });

  const createSnapPayment = async (userId, checkoutId) => {
    assertEnabled();
    const checkout = await loadOwnedCheckout(userId, checkoutId);
    if (checkout.status !== 'PENDING_PAYMENT') throw new BadRequestError('This checkout is not waiting for payment.');

    const amount = Math.round(checkout.total);
    if (amount < 1) throw new BadRequestError('Total must be greater than zero');
    const deadline = new Date(checkout.expiresAt);
    if (deadline.getTime() - Date.now() < MIN_REMAINING_MS) {
      throw new BadRequestError('Payment time is almost up. Please place the order again.');
    }

    const providerOrderId = `${checkout.id}-${Date.now().toString(36)}`;
    const reservation = await paymentRepository.reserveAttempt({ checkoutId: checkout.id, provider: PROVIDER, providerOrderId, amount, expiresAt: deadline });
    if (reservation.inProgress) throw new ConflictError('Your payment is being prepared, try again in a few seconds.');
    if (reservation.reused) return toSnapResponse(reservation.reused);

    const attempt = reservation.created;
    const items = checkout.orders.flatMap((o) => o.items.map((i) => ({ productId: i.productId, id: i.id, productName: i.productName, price: i.unitPrice, quantity: i.quantity })));
    const payload = buildSnapPayload({
      order: { id: checkout.id, total: checkout.total, items, shippingFee: checkout.shippingTotal },
      providerOrderId,
      customer: { name: checkout.buyer.name, email: checkout.buyer.email, phone: checkout.orders[0]?.shipToPhone || checkout.buyer.phone },
      enabledPayments: paymentConfig.enabledPayments,
      expiryMinutes: (deadline.getTime() - Date.now()) / 60_000,
      finishUrl: `${paymentConfig.frontendUrl}/checkout/${checkout.id}`,
    });

    try {
      const { token, redirectUrl } = await midtransGateway.createSnapTransaction(payload, { notificationUrl: paymentConfig.notificationUrl || undefined });
      const saved = await paymentRepository.attachSnapToken(attempt.id, { snapToken: token, redirectUrl });
      logger.info({ checkoutId: checkout.id, providerOrderId }, 'Midtrans Snap transaction created');
      return toSnapResponse(saved);
    } catch (err) {
      await paymentRepository.markAttemptFailed(attempt.id, 'snap_error').catch(() => {});
      logger.error({ checkoutId: checkout.id, providerOrderId, err: { message: err.message, httpStatus: err.httpStatus, cause: err.cause?.code } }, 'Midtrans Snap creation failed');
      throw new AppError('Could not start the payment. Please try again.', 502);
    }
  };

  /** Side effects after a checkout is paid: tell the buyer and every seller. */
  const afterPaid = async (checkout) => {
    const orders = await prisma.order.findMany({
      where: { checkoutId: checkout.id },
      include: { items: true, seller: { select: { username: true } }, buyer: { select: { username: true } } },
    });
    notificationService.notify(checkout.buyerId, {
      type: 'PAYMENT_RECEIVED',
      title: 'Payment received',
      message: `We received ${formatRupiah(checkout.total)}. ${orders.length > 1 ? `Your ${orders.length} sellers have` : 'The seller has'} 2 business days to ship.`,
      link: orders.length === 1 ? `/orders/${orders[0].id}` : '/orders',
      email: {
        subject: 'Payment received',
        headline: `Thanks! We received ${formatRupiah(checkout.total)}`,
        paragraphs: ['Your money is held safely by Spill the Bill and only goes to the seller after you confirm you received your items.'],
        details: orders.map((o) => [`Order ${o.code}`, `${o.items.map((i) => i.productName).join(', ')} — from @${o.seller.username}`]),
        steps: ['The seller accepts and packs your order.', 'They ship within 2 business days and add the tracking number.', 'Confirm you received it — then the seller gets paid.'],
        buttonLabel: 'Track your order',
      },
    });
    for (const o of orders) {
      notificationService.notify(o.sellerId, {
        type: 'ORDER_PAID',
        title: 'You made a sale!',
        message: `@${o.buyer.username} paid for order ${o.code}. Accept it and ship before ${formatWibShort(o.shipDeadline)}.`,
        link: `/sales/${o.id}`,
        email: {
          subject: `New order ${o.code} — please ship`,
          tag: `Order ${o.code}`,
          headline: 'You made a sale!',
          paragraphs: [`@${o.buyer.username} paid for ${o.items.map((i) => `"${i.productName}"`).join(', ')}. Accept the order, print the label and drop the parcel at ${o.courierName}.`],
          details: [['Ship before', formatWibShort(o.shipDeadline)], ['Courier', `${o.courierName} ${o.courierService}`], ['You will earn', formatRupiah(o.sellerEarnings)]],
          steps: ['Accept the order.', 'Print the shipping label and pack the item.', 'Drop it at the courier and enter the tracking number.'],
          note: 'If you do not ship in time the order is cancelled automatically and the buyer is refunded.',
          buttonLabel: 'Open order',
        },
      });
      notificationService.signal(o.sellerId, 'order:updated', { orderId: o.id });
    }
    notificationService.signal(checkout.buyerId, 'checkout:updated', { checkoutId: checkout.id });
    // Other buyers' deals on items that are now sold out.
    const soldOut = await prisma.product.findMany({ where: { id: { in: orders.flatMap((o) => o.items.map((i) => i.productId)).filter(Boolean) }, stock: 0 }, select: { id: true } });
    for (const p of soldOut) await offerService.closeOffersForProduct(p.id, 'The item was sold to another buyer.');
  };

  const formatWibShort = (d) =>
    d ? `${new Date(d).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })} WIB` : '-';

  const afterLatePayment = async (paymentTx, result) => {
    notificationService.notify(result.buyerId, {
      type: 'REFUND_CREDITED',
      title: 'Late payment refunded',
      message: `Your payment of ${formatRupiah(paymentTx.amount)} arrived after the checkout had ${result.previousStatus === 'PAID' ? 'already been paid' : 'expired'}. We added it to your refund balance — withdraw it anytime from your wallet.`,
      link: '/wallet',
      email: {
        subject: 'Your payment was refunded to your balance',
        headline: `${formatRupiah(paymentTx.amount)} added to your refund balance`,
        paragraphs: ['Your QRIS payment arrived after this checkout could no longer be paid, so no order was placed. The money is in your refund balance and you can withdraw it to your bank account at no cost.'],
        buttonLabel: 'Open wallet',
      },
    });
    notificationService.notifyAdmins({ type: 'ADMIN_LATE_PAYMENT', title: 'Late payment refunded to balance', message: `${paymentTx.providerOrderId}: ${formatRupiah(paymentTx.amount)} (checkout ${result.previousStatus}).`, link: '/admin/transactions' });
  };

  /** Apply an authoritative status (fetched from Midtrans with our server key) to an attempt. */
  const reconcile = async (paymentTx, gatewayStatus) => {
    if (!gatewayStatus) return { status: paymentTx.status, changed: false };
    if (gatewayStatus.order_id !== paymentTx.providerOrderId) {
      logger.error({ expected: paymentTx.providerOrderId, got: gatewayStatus.order_id }, 'Midtrans order_id mismatch');
      return { status: paymentTx.status, changed: false };
    }
    const grossAmount = parseGrossAmount(gatewayStatus.gross_amount);
    if (grossAmount !== paymentTx.amount) {
      logger.error({ providerOrderId: paymentTx.providerOrderId, expected: paymentTx.amount, got: grossAmount }, 'Midtrans amount mismatch — status not applied');
      return { status: paymentTx.status, changed: false };
    }
    const status = mapTransactionStatus(gatewayStatus);
    if (!status) {
      logger.warn({ providerOrderId: paymentTx.providerOrderId, transactionStatus: gatewayStatus.transaction_status }, 'Unknown Midtrans status');
      return { status: paymentTx.status, changed: false };
    }
    const { holidays } = await settingsService.get();
    const result = await paymentRepository.applyStatus({
      paymentTx, status, providerStatus: gatewayStatus.transaction_status, paymentType: gatewayStatus.payment_type, raw: pickStoredFields(gatewayStatus), holidays,
    });
    if (result.checkoutPaid) {
      logger.info({ checkoutId: paymentTx.checkoutId, providerOrderId: paymentTx.providerOrderId }, 'Checkout paid via Midtrans');
      await afterPaid(result.checkout).catch((err) => logger.error({ err: { message: err.message } }, 'afterPaid failed'));
    }
    if (result.latePayment) {
      logger.error({ checkoutId: paymentTx.checkoutId, providerOrderId: paymentTx.providerOrderId, previousStatus: result.previousStatus }, 'Payment for a checkout that is no longer payable — refunded to balance');
      await afterLatePayment(paymentTx, result).catch(() => {});
    }
    return { status, ...result };
  };

  /** Webhook entry point (HTTP notification from Midtrans). */
  const handleNotification = async (body) => {
    const parsed = notificationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestError('Invalid notification payload');
    const notification = parsed.data;
    if (!isValidSignature(notification, paymentConfig.serverKey)) {
      logger.warn({ providerOrderId: notification.order_id }, 'Midtrans notification rejected: invalid signature');
      throw new ForbiddenError('Invalid signature');
    }
    const paymentTx = await paymentRepository.findByProviderOrderId(notification.order_id);
    if (!paymentTx) {
      logger.warn({ providerOrderId: notification.order_id }, 'Midtrans notification for unknown order_id ignored');
      return { ignored: true };
    }
    // The body is only a trigger: re-read the transaction from Midtrans before changing anything.
    const gatewayStatus = await midtransGateway.getStatus(notification.order_id);
    const result = await reconcile(paymentTx, gatewayStatus);
    return { status: result.status };
  };

  /** Buyer-triggered status pull — after the Snap popup closes, and when webhooks cannot reach us. */
  const syncPayment = async (userId, checkoutId) => {
    assertEnabled();
    await loadOwnedCheckout(userId, checkoutId);
    const pending = await paymentRepository.findPendingByCheckoutId(checkoutId, PROVIDER);
    try {
      for (const paymentTx of pending) await reconcile(paymentTx, await midtransGateway.getStatus(paymentTx.providerOrderId));
    } catch (err) {
      logger.error({ checkoutId, err: { message: err.message, httpStatus: err.httpStatus, cause: err.cause?.code } }, 'Midtrans status sync failed');
      throw new AppError('Could not check the payment status. Try again in a moment.', 502);
    }
    const checkout = await prisma.checkout.findUnique({ where: { id: checkoutId }, select: { status: true, orders: { select: { id: true } } } });
    return { checkoutId, status: checkout.status, paid: checkout.status === 'PAID', orderIds: checkout.orders.map((o) => o.id) };
  };

  /**
   * Must run before an unpaid checkout is closed. A paid attempt wins over the
   * cancellation; an unpaid one is expired at Midtrans so it can no longer be
   * paid. Throws if Midtrans is unreachable — callers must not cancel blindly.
   */
  const closeOpenAttempts = async (checkoutId) => {
    const pending = await paymentRepository.findPendingByCheckoutId(checkoutId, PROVIDER);
    if (pending.length === 0) return { paid: false };
    if (!paymentConfig.enabled) {
      logger.warn({ checkoutId }, 'Open Midtrans attempts found but gateway is disabled — cannot verify');
      return { paid: false };
    }
    let paid = false;
    for (const paymentTx of pending) {
      let status = await midtransGateway.getStatus(paymentTx.providerOrderId);
      if (status && mapTransactionStatus(status) === PAYMENT_STATUS.PENDING) {
        try {
          status = (await midtransGateway.expire(paymentTx.providerOrderId)) ?? status;
        } catch {
          status = await midtransGateway.getStatus(paymentTx.providerOrderId);
        }
      }
      if (!status) {
        // Buyer never picked a method. If they still pay through an open popup,
        // the webhook refunds it to their balance as a late payment.
        await paymentRepository.applyStatus({ paymentTx, status: PAYMENT_STATUS.EXPIRED, providerStatus: 'not_started' });
        continue;
      }
      const result = await reconcile(paymentTx, status);
      if (result.status === PAYMENT_STATUS.PAID) paid = true;
    }
    return { paid };
  };

  return { getPublicConfig, createSnapPayment, handleNotification, syncPayment, closeOpenAttempts };
};
