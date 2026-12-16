import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { formatRupiah } from '../domain/money.js';
import { parseEtdMaxDays } from '../domain/shipping.js';
import { addDays, HOUR } from '../domain/time.js';
import {
  AUTO_COMPLETE_AFTER_DELIVERY_DAYS,
  AUTO_COMPLETE_AFTER_ETA_DAYS,
  AUTO_COMPLETE_EXTENSION_DAYS,
  CANCEL_REASON_LABEL,
  IN_TRANSIT_STATUSES,
  ORDER_STATUS_LABEL,
  REVIEW_WINDOW_DAYS,
  TO_SHIP_STATUSES,
} from '../domain/order-state.js';
import { releaseStock } from './checkout.service.js';

export const OPEN_CASE_STATUSES = ['OPEN', 'ESCALATED', 'AWAITING_RETURN', 'RETURN_SHIPPED'];
const TRACKING_RE = /^[A-Za-z0-9-]{6,40}$/;

const BUYER_TABS = {
  to_pay: ['PENDING_PAYMENT'],
  active: ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED'],
  completed: ['COMPLETED'],
  cancelled: ['CANCELLED', 'REFUNDED'],
};
const SELLER_TABS = {
  to_ship: ['PAID', 'ACCEPTED'],
  shipped: ['SHIPPED', 'DELIVERED'],
  completed: ['COMPLETED'],
  cancelled: ['CANCELLED', 'REFUNDED'],
};

export const wib = (d) =>
  d ? `${new Date(d).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })} WIB` : '-';

const ORDER_INCLUDE = {
  items: true,
  buyer: { select: { id: true, username: true, name: true, avatarUrl: true } },
  seller: { select: { id: true, username: true, name: true, avatarUrl: true } },
  cases: { orderBy: { createdAt: 'desc' }, select: { id: true, type: true, status: true, reason: true, resolution: true, refundAmount: true, createdAt: true, respondBy: true } },
};

export const makeOrderService = ({ prisma, walletService, notificationService, paymentService, checkoutService, shippingService, config: appConfig, logger }) => {
  const notify = (...a) => notificationService.notify(...a);
  const signalBoth = (o) => {
    notificationService.signal(o.buyerId, 'order:updated', { orderId: o.id });
    notificationService.signal(o.sellerId, 'order:updated', { orderId: o.id });
  };

  const history = (tx, orderId, status, actor, notes) => tx.orderStatusHistory.create({ data: { orderId, status, actor, notes } });

  const openCaseOf = (order) => order.cases?.find((c) => OPEN_CASE_STATUSES.includes(c.status)) ?? null;

  const actionsFor = (order, role, reviewed) => {
    const openCase = openCaseOf(order);
    const a = [];
    if (role === 'BUYER') {
      if (order.status === 'PENDING_PAYMENT') a.push('PAY', 'CANCEL_CHECKOUT');
      if (order.status === 'PAID') a.push('CANCEL');
      if (order.status === 'ACCEPTED' && !openCase) a.push('REQUEST_CANCEL');
      if (IN_TRANSIT_STATUSES.includes(order.status) && !openCase) {
        a.push('CONFIRM_RECEIVED', 'OPEN_RETURN');
        if (!order.completionExtended && order.autoCompleteAt) a.push('EXTEND');
      }
      if (order.status === 'COMPLETED' && !reviewed && order.completedAt && addDays(order.completedAt, REVIEW_WINDOW_DAYS) > new Date()) a.push('REVIEW');
    } else {
      if (order.status === 'PAID') a.push('ACCEPT', 'CANCEL');
      if (order.status === 'ACCEPTED') {
        a.push('PRINT_LABEL');
        if (!openCase) a.push('SHIP', 'CANCEL');
      }
      if (order.status === 'SHIPPED') a.push('PRINT_LABEL');
    }
    if (openCase) a.push('VIEW_CASE');
    return a;
  };

  const shape = (o, role, { reviewed = false, full = false } = {}) => ({
    id: o.id,
    code: o.code,
    checkoutId: o.checkoutId,
    status: o.status,
    statusLabel: ORDER_STATUS_LABEL[o.status],
    cancelReason: o.cancelReason,
    cancelReasonLabel: o.cancelReason ? CANCEL_REASON_LABEL[o.cancelReason] : null,
    cancelNote: o.cancelNote,
    role,
    buyer: o.buyer,
    seller: o.seller,
    items: o.items.map((i) => ({ id: i.id, productId: i.productId, name: i.productName, image: i.productImage, listPrice: i.listPrice, unitPrice: i.unitPrice, quantity: i.quantity, offerId: i.offerId, condition: i.productCondition, hasFlaws: i.hasFlaws, flawNotes: i.flawNotes })),
    itemsSubtotal: o.itemsSubtotal,
    shippingFee: o.shippingFee,
    shippingCost: o.shippingCost,
    freeShipping: o.freeShipping,
    total: o.total,
    refundedAmount: o.refundedAmount,
    ...(role === 'SELLER' || role === 'ADMIN' ? { commissionRate: o.commissionRate, commissionAmount: o.commissionAmount, sellerEarnings: o.sellerEarnings, releasedAt: o.releasedAt } : {}),
    courier: { code: o.courierCode, name: o.courierName, service: o.courierService, etd: o.courierEtd },
    trackingNumber: o.trackingNumber,
    trackingStatus: o.trackingStatus,
    chargeableWeightGrams: o.chargeableWeightGrams,
    shipTo: { name: o.shipToName, phone: o.shipToPhone, address: o.shipToAddress, city: o.shipToCity, province: o.shipToProvince, postalCode: o.shipToPostalCode },
    shipFrom: role === 'BUYER' ? { city: o.shipFromCity, province: o.shipFromProvince } : { name: o.shipFromName, phone: o.shipFromPhone, address: o.shipFromAddress, city: o.shipFromCity, province: o.shipFromProvince, postalCode: o.shipFromPostalCode },
    buyerNote: o.buyerNote,
    paidAt: o.paidAt,
    acceptedAt: o.acceptedAt,
    shipDeadline: o.shipDeadline,
    shippedAt: o.shippedAt,
    deliveredAt: o.deliveredAt,
    autoCompleteAt: o.autoCompleteAt,
    completionExtended: o.completionExtended,
    completedAt: o.completedAt,
    cancelledAt: o.cancelledAt,
    refundedAt: o.refundedAt,
    createdAt: o.createdAt,
    cases: o.cases,
    openCase: openCaseOf(o),
    reviewed,
    actions: role === 'ADMIN' ? [] : actionsFor(o, role, reviewed),
    ...(full ? { history: o.statusHistory?.map((h) => ({ status: h.status, actor: h.actor, notes: h.notes, createdAt: h.createdAt })), tracking: o.trackingData ?? null, trackingCheckedAt: o.trackingCheckedAt } : {}),
  });

  const load = async (orderId) => {
    const o = await prisma.order.findUnique({ where: { id: orderId }, include: { ...ORDER_INCLUDE, statusHistory: { orderBy: { createdAt: 'asc' } }, sellerReview: { select: { id: true } } } });
    if (!o) throw new NotFoundError('Order not found');
    return o;
  };

  const loadAs = async (userId, orderId, role) => {
    const o = await load(orderId);
    if (role === 'BUYER' && o.buyerId !== userId) throw new ForbiddenError('This is not your order');
    if (role === 'SELLER' && o.sellerId !== userId) throw new ForbiddenError('This is not your sale');
    return o;
  };

  // ── Lists & detail ────────────────────────────────────────────────────────

  const list = async (userId, { role = 'buying', tab, page = 1, limit = 20 } = {}) => {
    const tabs = role === 'selling' ? SELLER_TABS : BUYER_TABS;
    const take = Math.min(50, Number(limit) || 20);
    const base = role === 'selling' ? { sellerId: userId, status: { not: 'PENDING_PAYMENT' } } : { buyerId: userId };
    const where = tabs[tab] ? { ...base, status: { in: tabs[tab] } } : base;
    const [rows, total, counts] = await Promise.all([
      prisma.order.findMany({ where, include: ORDER_INCLUDE, orderBy: { createdAt: 'desc' }, skip: (Math.max(1, Number(page) || 1) - 1) * take, take }),
      prisma.order.count({ where }),
      prisma.order.groupBy({ by: ['status'], where: base, _count: true }),
    ]);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c._count]));
    const tabCounts = Object.fromEntries(Object.entries(tabs).map(([k, statuses]) => [k, statuses.reduce((s, st) => s + (byStatus[st] ?? 0), 0)]));
    const r = role === 'selling' ? 'SELLER' : 'BUYER';
    return { items: rows.map((o) => shape(o, r)), total, tabCounts };
  };

  const get = async (userId, orderId) => {
    const o = await load(orderId);
    const role = o.buyerId === userId ? 'BUYER' : o.sellerId === userId ? 'SELLER' : null;
    if (!role) throw new ForbiddenError('This is not your order');
    return shape(o, role, { reviewed: !!o.sellerReview, full: true });
  };

  const adminGet = async (orderId) => {
    const o = await load(orderId);
    const [payments, ledger] = await Promise.all([
      prisma.paymentTransaction.findMany({ where: { checkoutId: o.checkoutId }, orderBy: { createdAt: 'desc' }, select: { providerOrderId: true, status: true, paymentType: true, amount: true, paidAt: true, createdAt: true } }),
      prisma.walletTransaction.findMany({ where: { orderId: o.id }, orderBy: { createdAt: 'asc' }, select: { userId: true, bucket: true, type: true, amount: true, note: true, createdAt: true } }),
    ]);
    return { ...shape(o, 'ADMIN', { full: true }), payments, ledger };
  };

  const adminList = async ({ status, q, page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const and = [];
    if (status) and.push({ status: { in: String(status).split(',') } });
    if (q) {
      const term = String(q).trim();
      and.push({ OR: [{ code: { contains: term.toUpperCase() } }, { buyer: { username: { contains: term.toLowerCase() } } }, { seller: { username: { contains: term.toLowerCase() } } }] });
    }
    const where = and.length ? { AND: and } : {};
    const [rows, total] = await Promise.all([
      prisma.order.findMany({ where, include: ORDER_INCLUDE, orderBy: { createdAt: 'desc' }, skip: (Math.max(1, Number(page) || 1) - 1) * take, take }),
      prisma.order.count({ where }),
    ]);
    return { items: rows.map((o) => shape(o, 'ADMIN')), total };
  };

  // ── Money movements ───────────────────────────────────────────────────────

  /**
   * Cancel a paid order that has not shipped and refund the buyer in full.
   * reactivate: put the item back on sale (buyer changed their mind) or park
   * it as INACTIVE (seller-side problem — they should check the listing first).
   */
  const cancelPaid = async (orderId, { reason, actor, note, reactivate }) => {
    const order = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.order.updateMany({
        where: { id: orderId, status: { in: TO_SHIP_STATUSES } },
        data: { status: 'CANCELLED', cancelReason: reason, cancelNote: note ?? null, cancelledAt: now, shipDeadline: null },
      });
      if (!count) throw new ConflictError('This order can no longer be cancelled.');
      const o = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
      await walletService.refundOrder(tx, o, { amount: o.total, note: `Refund for cancelled order ${o.code}`, key: `refund:${o.id}` });
      await tx.order.update({ where: { id: o.id }, data: { refundedAmount: o.total, refundedAt: now } });
      await releaseStock(tx, o.items, { reactivate });
      await history(tx, o.id, 'CANCELLED', actor, `${CANCEL_REASON_LABEL[reason]}${note ? ` — ${note}` : ''}. ${formatRupiah(o.total)} refunded to the buyer's balance.`);
      return o;
    });

    const label = CANCEL_REASON_LABEL[reason];
    notify(order.buyerId, {
      type: 'ORDER_CANCELLED',
      title: `Order ${order.code} cancelled`,
      message: `${label}. ${formatRupiah(order.total)} was added to your refund balance.`,
      link: `/orders/${order.id}`,
      email: {
        subject: `Order ${order.code} was cancelled`,
        tag: `Order ${order.code}`,
        headline: 'Your order was cancelled and refunded',
        paragraphs: [`${label}${note ? `: ${note}` : ''}.`, `We added ${formatRupiah(order.total)} to your refund balance. You can withdraw it to your bank account anytime, free of charge.`],
        buttonLabel: 'Open wallet',
      },
    });
    notify(order.sellerId, {
      type: 'ORDER_CANCELLED',
      title: `Order ${order.code} cancelled`,
      message: `${label}.${reactivate ? '' : ' The listing was paused — reactivate it when you are ready.'}`,
      link: `/sales/${order.id}`,
      email: reason === 'SELLER_CANCELLED' ? undefined : { subject: `Order ${order.code} was cancelled`, tag: `Order ${order.code}`, headline: 'An order was cancelled', paragraphs: [`${label}. The buyer was refunded.`] },
    });
    signalBoth(order);
    return order;
  };

  /** Finish an order and release the seller's money. Idempotent. */
  const complete = async (orderId, { actor, note }) => {
    const order = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.order.updateMany({
        where: { id: orderId, status: { in: IN_TRANSIT_STATUSES } },
        data: { status: 'COMPLETED', completedAt: now, autoCompleteAt: null, releasedAt: now },
      });
      if (!count) return null;
      const o = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
      await walletService.releaseOrder(tx, o);
      for (const i of o.items) {
        if (i.productId) await tx.product.updateMany({ where: { id: i.productId }, data: { soldCount: { increment: i.quantity } } });
      }
      await history(tx, o.id, 'COMPLETED', actor, note);
      return o;
    });
    if (!order) return null;
    notify(order.sellerId, {
      type: 'ORDER_COMPLETED',
      title: 'You got paid',
      message: `Order ${order.code} is complete. ${formatRupiah(order.sellerEarnings)} was added to your earnings.`,
      link: '/wallet',
      email: {
        subject: `You got paid for order ${order.code}`,
        tag: `Order ${order.code}`,
        headline: `${formatRupiah(order.sellerEarnings)} added to your earnings`,
        paragraphs: ['The order is complete. You can withdraw your earnings to your bank account from your wallet.'],
        details: [['Items', formatRupiah(order.itemsSubtotal)], ['Shipping', formatRupiah(order.shippingFee)], [`Fee (${order.commissionRate}%)`, `− ${formatRupiah(order.commissionAmount)}`], ['You earned', formatRupiah(order.sellerEarnings)]],
        buttonLabel: 'Open wallet',
      },
    });
    notify(order.buyerId, { type: 'ORDER_COMPLETED', title: 'Order complete', message: `Order ${order.code} is complete. How was it? Leave a review for the seller.`, link: `/orders/${order.id}` });
    signalBoth(order);
    return order;
  };

  // ── Seller actions ────────────────────────────────────────────────────────

  const accept = async (sellerId, orderId) => {
    await loadAs(sellerId, orderId, 'SELLER');
    const { count } = await prisma.order.updateMany({ where: { id: orderId, sellerId, status: 'PAID' }, data: { status: 'ACCEPTED', acceptedAt: new Date() } });
    if (!count) throw new ConflictError('This order cannot be accepted any more.');
    await history(prisma, orderId, 'ACCEPTED', 'SELLER', 'Seller accepted the order');
    const o = await load(orderId);
    notify(o.buyerId, { type: 'ORDER_ACCEPTED', title: 'Seller is packing your order', message: `@${o.seller.username} accepted order ${o.code} and will ship before ${wib(o.shipDeadline)}.`, link: `/orders/${o.id}` });
    signalBoth(o);
    return shape(o, 'SELLER', { full: true });
  };

  const ship = async (sellerId, orderId, { trackingNumber } = {}) => {
    const resi = String(trackingNumber ?? '').trim().toUpperCase();
    if (!TRACKING_RE.test(resi)) throw new BadRequestError('Enter the tracking number (resi) printed on the courier receipt.');
    const order = await loadAs(sellerId, orderId, 'SELLER');
    if (openCaseOf(order)) throw new ConflictError('The buyer asked to cancel this order. Respond to the request first.');
    if (order.status === 'PAID') throw new BadRequestError('Accept the order first.');
    const dup = await prisma.order.findFirst({ where: { trackingNumber: resi, courierCode: order.courierCode, id: { not: orderId } }, select: { id: true } });
    if (dup) throw new ConflictError('This tracking number is already used on another order.');
    const now = new Date();
    const autoCompleteAt = addDays(now, parseEtdMaxDays(order.courierEtd) + AUTO_COMPLETE_AFTER_ETA_DAYS);
    const { count } = await prisma.order.updateMany({
      where: { id: orderId, status: 'ACCEPTED', cases: { none: { status: { in: OPEN_CASE_STATUSES } } } },
      data: { status: 'SHIPPED', trackingNumber: resi, shippedAt: now, shipDeadline: null, autoCompleteAt },
    });
    if (!count) throw new ConflictError('This order cannot be shipped any more.');
    await history(prisma, orderId, 'SHIPPED', 'SELLER', `Shipped with ${order.courierName} ${order.courierService}, tracking ${resi}`);
    notify(order.buyerId, {
      type: 'ORDER_SHIPPED',
      title: 'Your order is on the way',
      message: `Order ${order.code} was shipped with ${order.courierName}. Tracking: ${resi}.`,
      link: `/orders/${order.id}`,
      email: {
        subject: `Order ${order.code} is on the way`,
        tag: `Order ${order.code}`,
        headline: 'Your order is on the way',
        paragraphs: [`@${order.seller.username} shipped your order with ${order.courierName} ${order.courierService}.`],
        details: [['Tracking number', resi], ['Courier', `${order.courierName} ${order.courierService}`], ['Estimated', order.courierEtd ? `${order.courierEtd} days` : '-']],
        steps: ['Check the item as soon as it arrives.', 'All good? Tap "Order received" so the seller gets paid.', 'Something wrong? Open a return request before the order completes.'],
        note: `If you do nothing, the order completes automatically on ${wib(autoCompleteAt)}.`,
        buttonLabel: 'Track order',
      },
    });
    signalBoth(order);
    return get(sellerId, orderId);
  };

  const sellerCancel = async (sellerId, orderId, { reason } = {}) => {
    const order = await loadAs(sellerId, orderId, 'SELLER');
    if (openCaseOf(order)) throw new ConflictError('Respond to the buyer’s request instead.');
    if (!reason || reason.trim().length < 5) throw new BadRequestError('Tell the buyer why you are cancelling (at least 5 characters).');
    await cancelPaid(orderId, { reason: 'SELLER_CANCELLED', actor: 'SELLER', note: reason.trim().slice(0, 200), reactivate: false });
    return get(sellerId, orderId);
  };

  const label = async (sellerId, orderId) => {
    const o = await loadAs(sellerId, orderId, 'SELLER');
    if (!['ACCEPTED', 'SHIPPED'].includes(o.status)) throw new BadRequestError('Accept the order to print its label.');
    return {
      id: o.id,
      code: o.code,
      createdAt: o.createdAt,
      courier: { code: o.courierCode, name: o.courierName, service: o.courierService },
      trackingNumber: o.trackingNumber,
      weightGrams: o.chargeableWeightGrams,
      freeShipping: o.freeShipping,
      from: { name: o.shipFromName, phone: o.shipFromPhone, address: o.shipFromAddress, city: o.shipFromCity, province: o.shipFromProvince, postalCode: o.shipFromPostalCode },
      to: { name: o.shipToName, phone: o.shipToPhone, address: o.shipToAddress, city: o.shipToCity, province: o.shipToProvince, postalCode: o.shipToPostalCode },
      items: o.items.map((i) => ({ name: i.productName, quantity: i.quantity })),
      buyerNote: o.buyerNote,
      orderUrl: notificationService.appUrl(`/sales/${o.id}`),
    };
  };

  // ── Buyer actions ─────────────────────────────────────────────────────────

  const buyerCancel = async (buyerId, orderId, { reason } = {}) => {
    const order = await loadAs(buyerId, orderId, 'BUYER');
    if (order.status === 'PENDING_PAYMENT') {
      // Unpaid: cancel the whole checkout (every seller in it).
      let paid;
      try {
        ({ paid } = await paymentService.closeOpenAttempts(order.checkoutId));
      } catch (err) {
        logger.error({ err: { message: err.message } }, 'closeOpenAttempts failed');
        throw new AppError('We could not confirm your payment status. Try again in a moment.', 502);
      }
      if (paid) throw new ConflictError('Your payment just went through, so this order can no longer be cancelled.');
      await checkoutService.closeUnpaid(order.checkoutId, { reason: 'BUYER_CANCELLED', actor: 'BUYER', note: 'Buyer cancelled before paying' });
      signalBoth(order);
      return get(buyerId, orderId);
    }
    if (order.status !== 'PAID') {
      throw new BadRequestError(order.status === 'ACCEPTED' ? 'The seller already accepted this order. Send a cancellation request instead.' : 'This order can no longer be cancelled.');
    }
    await cancelPaid(orderId, { reason: 'BUYER_CANCELLED', actor: 'BUYER', note: reason?.trim().slice(0, 200) || null, reactivate: true });
    return get(buyerId, orderId);
  };

  const confirmReceived = async (buyerId, orderId) => {
    const order = await loadAs(buyerId, orderId, 'BUYER');
    if (openCaseOf(order)) throw new ConflictError('This order has an open request. Close it first.');
    if (!IN_TRANSIT_STATUSES.includes(order.status)) throw new BadRequestError('This order is not waiting for confirmation.');
    await complete(orderId, { actor: 'BUYER', note: 'Buyer confirmed the order was received' });
    return get(buyerId, orderId);
  };

  const extend = async (buyerId, orderId) => {
    const order = await loadAs(buyerId, orderId, 'BUYER');
    if (!IN_TRANSIT_STATUSES.includes(order.status) || order.completionExtended || !order.autoCompleteAt || openCaseOf(order)) throw new BadRequestError('You cannot extend this order.');
    const autoCompleteAt = addDays(order.autoCompleteAt, AUTO_COMPLETE_EXTENSION_DAYS);
    await prisma.order.update({ where: { id: orderId }, data: { autoCompleteAt, completionExtended: true } });
    await history(prisma, orderId, order.status, 'BUYER', `Buyer extended the confirmation time to ${wib(autoCompleteAt)}`);
    notify(order.sellerId, { type: 'ORDER_EXTENDED', title: 'Buyer needs more time', message: `The buyer of order ${order.code} extended the confirmation time by ${AUTO_COMPLETE_EXTENSION_DAYS} days.`, link: `/sales/${order.id}` });
    signalBoth(order);
    return get(buyerId, orderId);
  };

  const markDelivered = async (orderId, deliveredAt) => {
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: { cases: { where: { status: { in: OPEN_CASE_STATUSES } }, select: { id: true } } } });
    const base = new Date(Math.max(deliveredAt.getTime(), Date.now() - 12 * HOUR));
    const autoCompleteAt = order.cases.length ? null : addDays(base, AUTO_COMPLETE_AFTER_DELIVERY_DAYS + (order.completionExtended ? AUTO_COMPLETE_EXTENSION_DAYS : 0));
    const { count } = await prisma.order.updateMany({ where: { id: orderId, status: 'SHIPPED' }, data: { status: 'DELIVERED', deliveredAt, autoCompleteAt } });
    if (!count) return;
    await history(prisma, orderId, 'DELIVERED', 'SYSTEM', 'The courier reported the parcel as delivered');
    notify(order.buyerId, {
      type: 'ORDER_DELIVERED',
      title: 'Delivered — please check your item',
      message: `Order ${order.code} was delivered. Confirm it is all good${autoCompleteAt ? ` before ${wib(autoCompleteAt)}, when it completes automatically` : ''}.`,
      link: `/orders/${order.id}`,
      email: autoCompleteAt
        ? {
            subject: `Order ${order.code} was delivered`,
            tag: `Order ${order.code}`,
            headline: 'Your parcel was delivered',
            paragraphs: ['Please check your item. If everything is fine, tap "Order received". If something is wrong, open a return request before the order completes.'],
            note: `The order completes automatically on ${wib(autoCompleteAt)}.`,
            buttonLabel: 'Check order',
          }
        : undefined,
    });
    notify(order.sellerId, { type: 'ORDER_DELIVERED', title: 'Parcel delivered', message: `Order ${order.code} was delivered to the buyer.`, link: `/sales/${order.id}` });
    signalBoth(order);
  };

  const refreshTracking = async (o) => {
    let t;
    try {
      t = await shippingService.track({ courier: o.courierCode, awb: o.trackingNumber });
    } finally {
      await prisma.order.update({ where: { id: o.id }, data: { trackingCheckedAt: new Date() } });
    }
    if (!t) return null;
    await prisma.order.update({ where: { id: o.id }, data: { trackingStatus: t.status, trackingData: { history: t.history, receiver: t.receiver } } });
    if (t.delivered && o.status === 'SHIPPED') await markDelivered(o.id, t.deliveredAt ?? new Date());
    return t;
  };

  /** Cached tracking for the order page; refreshes from the courier at most once an hour. */
  const tracking = async (userId, orderId) => {
    const o = await load(orderId);
    if (o.buyerId !== userId && o.sellerId !== userId) throw new ForbiddenError('This is not your order');
    if (o.trackingNumber && IN_TRANSIT_STATUSES.includes(o.status) && (!o.trackingCheckedAt || Date.now() - o.trackingCheckedAt.getTime() > HOUR)) {
      await refreshTracking(o).catch(() => null);
    }
    const fresh = await prisma.order.findUnique({ where: { id: orderId }, select: { trackingData: true, trackingStatus: true, trackingCheckedAt: true, status: true, trackingNumber: true } });
    return fresh;
  };

  // ── Timers (called by the job runner) ─────────────────────────────────────

  const runShipDeadlines = async (now = new Date()) => {
    const due = await prisma.order.findMany({ where: { status: { in: TO_SHIP_STATUSES }, shipDeadline: { not: null } }, select: { id: true, code: true, sellerId: true, shipDeadline: true, shipRemindersSent: true } });
    let cancelled = 0;
    for (const o of due) {
      const msLeft = o.shipDeadline.getTime() - now.getTime();
      if (msLeft <= 0) {
        await cancelPaid(o.id, { reason: 'SHIP_DEADLINE', actor: 'SYSTEM', reactivate: false }).then(() => { cancelled += 1; }, () => null);
        continue;
      }
      const stage = msLeft <= 8 * HOUR ? 2 : msLeft <= 24 * HOUR ? 1 : 0;
      if (stage > o.shipRemindersSent) {
        const { count } = await prisma.order.updateMany({ where: { id: o.id, shipRemindersSent: o.shipRemindersSent }, data: { shipRemindersSent: stage } });
        if (!count) continue;
        notify(o.sellerId, {
          type: 'SHIP_REMINDER',
          title: stage === 2 ? '⏰ Last chance to ship' : 'Reminder: ship your order',
          message: `Ship order ${o.code} before ${wib(o.shipDeadline)} or it will be cancelled and refunded.`,
          link: `/sales/${o.id}`,
          email: {
            subject: stage === 2 ? `Last chance to ship order ${o.code}` : `Please ship order ${o.code}`,
            tag: `Order ${o.code}`,
            headline: stage === 2 ? 'Your order is about to be cancelled' : 'Your buyer is waiting',
            paragraphs: [`Drop the parcel at the courier and enter the tracking number before ${wib(o.shipDeadline)}. Otherwise the order is cancelled automatically and the buyer is refunded.`],
            buttonLabel: 'Open order',
          },
        });
      }
    }
    return cancelled;
  };

  const runAutoComplete = async (now = new Date()) => {
    const due = await prisma.order.findMany({
      where: { status: { in: IN_TRANSIT_STATUSES }, autoCompleteAt: { lt: now }, cases: { none: { status: { in: OPEN_CASE_STATUSES } } } },
      select: { id: true },
      take: 200,
    });
    let done = 0;
    for (const o of due) if (await complete(o.id, { actor: 'SYSTEM', note: 'Completed automatically — the buyer did not report a problem' }).catch(() => null)) done += 1;
    return done;
  };

  /** Small batches: the free courier API plan allows ~100 lookups a day. */
  const runTrackingBatch = async (batchSize = appConfig?.TRACKING_BATCH_SIZE ?? 5) => {
    const stale = await prisma.order.findMany({
      where: { status: 'SHIPPED', trackingNumber: { not: null }, OR: [{ trackingCheckedAt: null }, { trackingCheckedAt: { lt: new Date(Date.now() - 12 * HOUR) } }] },
      orderBy: { trackingCheckedAt: { sort: 'asc', nulls: 'first' } },
      take: batchSize,
    });
    for (const o of stale) await refreshTracking(o).catch((err) => logger.warn({ orderId: o.id, err: { message: err.message } }, 'Tracking refresh failed'));
    return stale.length;
  };

  /** Close checkouts whose payment window passed (stock goes back on sale). */
  const runCheckoutExpiry = async (now = new Date()) => {
    const due = await prisma.checkout.findMany({ where: { status: 'PENDING_PAYMENT', expiresAt: { lt: now } }, select: { id: true, buyerId: true }, take: 100 });
    let expired = 0;
    for (const c of due) {
      try {
        const { paid } = await paymentService.closeOpenAttempts(c.id);
        if (paid) continue;
        if (await checkoutService.closeUnpaid(c.id, { reason: 'UNPAID', actor: 'SYSTEM', note: 'Payment window expired' })) {
          expired += 1;
          notificationService.signal(c.buyerId, 'checkout:updated', { checkoutId: c.id });
        }
      } catch (err) {
        logger.warn({ checkoutId: c.id, err: { message: err.message } }, 'Checkout expiry deferred');
      }
    }
    return expired;
  };

  /** Payment reminder ~10 minutes before an unpaid checkout expires (once). */
  const runPaymentReminders = async (now = new Date()) => {
    const soon = await prisma.checkout.findMany({
      where: { status: 'PENDING_PAYMENT', expiresAt: { gt: now, lt: new Date(now.getTime() + 10 * 60_000) }, createdAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
      select: { id: true, buyerId: true, total: true, expiresAt: true },
    });
    for (const c of soon) {
      const already = await prisma.notification.findFirst({ where: { userId: c.buyerId, type: 'PAYMENT_REMINDER', link: `/checkout/${c.id}` }, select: { id: true } });
      if (already) continue;
      await notify(c.buyerId, { type: 'PAYMENT_REMINDER', title: 'Finish your payment', message: `Pay ${formatRupiah(c.total)} before ${wib(c.expiresAt)} or your items go back on sale.`, link: `/checkout/${c.id}` });
    }
    return soon.length;
  };

  return {
    list, get, load, adminGet, adminList, accept, ship, sellerCancel, label, buyerCancel, confirmReceived, extend, tracking,
    cancelPaid, complete, markDelivered, runShipDeadlines, runAutoComplete, runTrackingBatch, runCheckoutExpiry, runPaymentReminders,
  };
};
