import { z } from 'zod';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { formatRupiah } from '../domain/money.js';
import { maskContactInfo } from '../domain/contact-filter.js';
import { addBusinessDays, addDays, addHours } from '../domain/time.js';
import { AUTO_COMPLETE_AFTER_DELIVERY_DAYS, IN_TRANSIT_STATUSES } from '../domain/order-state.js';
import { OPEN_CASE_STATUSES, wib } from './order.service.js';
import { releaseStock } from './checkout.service.js';

export const CANCEL_REASONS = {
  CHANGED_MIND: 'I changed my mind',
  WRONG_ADDRESS: 'I entered the wrong address',
  FOUND_CHEAPER: 'I found it cheaper elsewhere',
  SELLER_ASKED: 'The seller asked me to cancel',
  OTHER: 'Other reason',
};

// Preloved = no returns for change of mind, fit or taste. A buyer can only claim when the
// item does not match the listing (photos, description, condition and disclosed flaws),
// or never arrived. Every "not as described" claim needs an unboxing video.
export const RETURN_REASONS = {
  NOT_RECEIVED: 'I did not receive the parcel',
  WRONG_ITEM: 'I received a different item',
  EMPTY_PARCEL: 'The parcel was empty',
  NOT_AS_DESCRIBED: 'It has flaws or damage the seller did not mention',
  MISSING_PARTS: 'Items or parts shown in the listing are missing',
  COUNTERFEIT: 'The item is not authentic',
};
// Labels for reasons that can no longer be chosen but may exist on older cases.
const LEGACY_RETURN_REASONS = { DAMAGED: 'The item arrived damaged' };
const reasonLabel = (c) => (c.type === 'CANCEL' ? CANCEL_REASONS : { ...LEGACY_RETURN_REASONS, ...RETURN_REASONS })[c.reason] ?? c.reason;
const VIDEO_REQUIRED = ['WRONG_ITEM', 'EMPTY_PARCEL', 'NOT_AS_DESCRIBED', 'MISSING_PARTS', 'COUNTERFEIT'];

const CANCEL_RESPONSE_HOURS = 24;
const RETURN_RESPONSE_DAYS = 2;
const TURN_DAYS = 2;
const RETURN_SHIP_BUSINESS_DAYS = 5;
const RETURN_AUTO_REFUND_DAYS = 10;
const MAX_RETURN_POSTAGE = 300_000;

const attachmentSchema = z.array(z.string().max(500).regex(/(^|\/)cases\/[\w-]+\.(webp|mp4|mov|webm)$/i, 'Invalid attachment')).max(6).default([]);
const isVideo = (url) => /\.(mp4|mov|webm)$/i.test(url);

const parse = (schema, input) => {
  const r = schema.safeParse(input);
  if (!r.success) throw new BadRequestError(r.error.errors.map((e) => e.message).join(', '));
  return r.data;
};

const CASE_INCLUDE = {
  order: {
    include: {
      items: true,
      buyer: { select: { id: true, username: true, name: true, avatarUrl: true } },
      seller: { select: { id: true, username: true, name: true, avatarUrl: true } },
    },
  },
  messages: { orderBy: { createdAt: 'asc' } },
};

export const makeCaseService = ({ prisma, orderService, walletService, notificationService, settingsService, logger }) => {
  const notify = (...a) => notificationService.notify(...a);
  const caseLink = (c, role) => (role === 'ADMIN' ? `/admin/cases/${c.id}` : `/cases/${c.id}`);

  const signal = (c) => {
    notificationService.signal(c.order.buyerId, 'case:updated', { caseId: c.id, orderId: c.orderId });
    notificationService.signal(c.order.sellerId, 'case:updated', { caseId: c.id, orderId: c.orderId });
    notificationService.signal(c.order.buyerId, 'order:updated', { orderId: c.orderId });
    notificationService.signal(c.order.sellerId, 'order:updated', { orderId: c.orderId });
  };

  const load = async (caseId) => {
    const c = await prisma.case.findUnique({ where: { id: caseId }, include: CASE_INCLUDE });
    if (!c) throw new NotFoundError('Request not found');
    return c;
  };

  const roleOf = (c, user) => {
    if (user.role === 'ADMIN') return 'ADMIN';
    if (c.order.buyerId === user.id) return 'BUYER';
    if (c.order.sellerId === user.id) return 'SELLER';
    return null;
  };

  const actionsFor = (c, role) => {
    const open = OPEN_CASE_STATUSES.includes(c.status);
    const a = [];
    if (!open) return a;
    const canChat = role === 'ADMIN' || !c.turn || c.turn === role;
    if (canChat) a.push('MESSAGE');
    if (role === 'BUYER' && ['OPEN', 'ESCALATED', 'AWAITING_RETURN'].includes(c.status)) a.push('WITHDRAW');
    if (role === 'SELLER' && c.status === 'OPEN' && !c.sellerDecision) {
      if (c.type === 'CANCEL') a.push('APPROVE', 'DECLINE');
      else a.push(...(c.reason === 'NOT_RECEIVED' ? [] : ['ACCEPT_RETURN']), 'REFUND_NO_RETURN', 'REJECT');
    }
    if (role === 'BUYER' && c.status === 'AWAITING_RETURN') a.push('SHIP_RETURN');
    if (role === 'SELLER' && c.status === 'RETURN_SHIPPED') a.push('CONFIRM_RETURN', 'DISPUTE_RETURN');
    if (role === 'ADMIN') a.push('RESOLVE');
    return a;
  };

  const shape = (c, role) => ({
    id: c.id,
    type: c.type,
    status: c.status,
    reason: c.reason,
    reasonLabel: reasonLabel(c),
    description: c.description,
    evidence: c.evidence,
    sellerDecision: c.sellerDecision,
    respondBy: c.respondBy,
    turn: c.turn,
    turnDeadline: c.turnDeadline,
    escalatedAt: c.escalatedAt,
    returnCourier: c.returnCourier,
    returnTrackingNumber: c.returnTrackingNumber,
    returnShipBy: c.returnShipBy,
    returnShippedAt: c.returnShippedAt,
    returnReceivedAt: c.returnReceivedAt,
    returnPostage: c.returnPostage,
    resolution: c.resolution,
    refundAmount: c.refundAmount,
    resolutionNote: c.resolutionNote,
    resolvedAt: c.resolvedAt,
    createdAt: c.createdAt,
    role,
    actions: actionsFor(c, role),
    order: {
      id: c.order.id, code: c.order.code, status: c.order.status, total: c.order.total, itemsSubtotal: c.order.itemsSubtotal, shippingFee: c.order.shippingFee,
      courierName: c.order.courierName, trackingNumber: c.order.trackingNumber, buyer: c.order.buyer, seller: c.order.seller,
      // What the listing promised when the buyer paid: the yardstick for "not as described".
      items: c.order.items.map((i) => ({ id: i.id, productId: i.productId, name: i.productName, image: i.productImage, unitPrice: i.unitPrice, quantity: i.quantity, condition: i.productCondition, hasFlaws: i.hasFlaws, flawNotes: i.flawNotes })),
      ...(role === 'BUYER' ? {} : { returnAddress: role === 'ADMIN' || c.status !== 'OPEN' ? { name: c.order.shipFromName, phone: c.order.shipFromPhone, address: c.order.shipFromAddress } : null }),
    },
    ...(role === 'BUYER' && ['AWAITING_RETURN', 'RETURN_SHIPPED'].includes(c.status)
      ? { returnAddress: { name: c.order.shipFromName, phone: c.order.shipFromPhone, address: c.order.shipFromAddress } }
      : {}),
    messages: c.messages.map((m) => ({ id: m.id, senderRole: m.senderRole, mine: role !== 'ADMIN' && m.senderRole === role, body: m.body, attachments: m.attachments, createdAt: m.createdAt })),
  });

  const get = async (user, caseId) => {
    const c = await load(caseId);
    const role = roleOf(c, user);
    if (!role) throw new ForbiddenError('This request is not yours');
    return shape(c, role);
  };

  const systemMessage = (tx, caseId, body) => tx.caseMessage.create({ data: { caseId, senderRole: 'SYSTEM', body } });

  // ── Open ──────────────────────────────────────────────────────────────────

  const openSchema = z.object({
    type: z.enum(['CANCEL', 'RETURN']),
    reason: z.string(),
    description: z.string().trim().min(10, 'Describe the problem in at least 10 characters').max(2000),
    evidence: attachmentSchema,
  });

  const open = async (buyerId, orderId, input) => {
    const data = parse(openSchema, input);
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: { cases: { where: { status: { in: OPEN_CASE_STATUSES } } }, seller: { select: { username: true } }, buyer: { select: { username: true } } } });
    if (!order) throw new NotFoundError('Order not found');
    if (order.buyerId !== buyerId) throw new ForbiddenError('This is not your order');
    if (order.cases.length) throw new ConflictError('This order already has an open request.');

    const now = new Date();
    let caseData;
    if (data.type === 'CANCEL') {
      if (order.status === 'PAID') throw new BadRequestError('The seller has not accepted yet — you can cancel the order directly.');
      if (order.status !== 'ACCEPTED') throw new BadRequestError('Cancellation requests are only possible after the seller accepts and before they ship.');
      if (!CANCEL_REASONS[data.reason]) throw new BadRequestError('Choose a reason');
      const respondBy = addHours(now, CANCEL_RESPONSE_HOURS);
      caseData = { type: 'CANCEL', respondBy, turn: 'SELLER', turnDeadline: respondBy };
    } else {
      if (!IN_TRANSIT_STATUSES.includes(order.status)) throw new BadRequestError('You can report a problem after the order ships and before it completes.');
      if (!RETURN_REASONS[data.reason]) throw new BadRequestError('Choose a reason');
      if (VIDEO_REQUIRED.includes(data.reason) && !data.evidence.some(isVideo)) {
        throw new BadRequestError('Please add your unboxing video. Claims without an unboxing video cannot be accepted.');
      }
      const respondBy = addDays(now, RETURN_RESPONSE_DAYS);
      caseData = { type: 'RETURN', respondBy, turn: 'SELLER', turnDeadline: respondBy };
    }

    const created = await prisma.$transaction(async (tx) => {
      const c = await tx.case.create({
        data: { orderId, ...caseData, reason: data.reason, description: maskContactInfo(data.description), evidence: data.evidence, openedById: buyerId },
      });
      await tx.caseMessage.create({ data: { caseId: c.id, senderId: buyerId, senderRole: 'BUYER', body: maskContactInfo(data.description), attachments: data.evidence } });
      // Pause the order timers while the request is open.
      await tx.order.update({ where: { id: orderId }, data: data.type === 'CANCEL' ? { shipDeadline: null } : { autoCompleteAt: null } });
      await tx.orderStatusHistory.create({ data: { orderId, status: order.status, actor: 'BUYER', notes: data.type === 'CANCEL' ? 'Buyer asked to cancel the order' : `Buyer reported a problem: ${RETURN_REASONS[data.reason]}` } });
      return c;
    });

    const isCancel = data.type === 'CANCEL';
    notify(order.sellerId, {
      type: isCancel ? 'CASE_CANCEL_REQUEST' : 'CASE_RETURN_REQUEST',
      title: isCancel ? 'Cancellation request' : 'Buyer reported a problem',
      message: `@${order.buyer.username} ${isCancel ? 'asked to cancel' : 'says the item does not match the listing for'} order ${order.code}. Respond before ${wib(caseData.respondBy)}.`,
      link: `/cases/${created.id}`,
      email: {
        subject: isCancel ? `Cancellation request for order ${order.code}` : `Problem reported on order ${order.code}`,
        tag: `Order ${order.code}`,
        headline: isCancel ? 'The buyer wants to cancel' : 'The buyer reported a problem',
        paragraphs: [
          `Reason: ${(isCancel ? CANCEL_REASONS : RETURN_REASONS)[data.reason]}.`,
          isCancel
            ? 'Please do not ship while this request is open. Approve it to refund the buyer, or decline and Spill the Bill will review it.'
            : 'Watch the buyer\'s unboxing video. Accept a return, refund without a return, or reject it with your own proof (packing video or photos). If you reject, Spill the Bill compares both sides and decides.',
        ],
        note: `If you do not respond before ${wib(caseData.respondBy)}, the request goes to Spill the Bill for a decision.`,
        buttonLabel: 'Respond',
      },
    });
    return get({ id: buyerId }, created.id);
  };

  // ── Resolution helpers ────────────────────────────────────────────────────

  const resumeOrderTimers = async (tx, order) => {
    if (order.status === 'ACCEPTED') {
      const { holidays } = await settingsService.get();
      await tx.order.update({ where: { id: order.id }, data: { shipDeadline: addBusinessDays(new Date(), 1, holidays), shipRemindersSent: 0 } });
    } else if (IN_TRANSIT_STATUSES.includes(order.status)) {
      await tx.order.update({ where: { id: order.id }, data: { autoCompleteAt: addDays(new Date(), AUTO_COMPLETE_AFTER_DELIVERY_DAYS) } });
    }
  };

  /** Full refund for a return: order → REFUNDED, buyer refunded (+ return postage when the item went back). */
  const refundReturn = async (caseId, { actor, note, itemReturned }) =>
    prisma.$transaction(async (tx) => {
      const c = await tx.case.findUnique({ where: { id: caseId }, include: { order: { include: { items: true } } } });
      const now = new Date();
      const { count } = await tx.order.updateMany({ where: { id: c.orderId, status: { in: IN_TRANSIT_STATUSES } }, data: { status: 'REFUNDED', refundedAt: now, refundedAmount: c.order.total, autoCompleteAt: null } });
      if (!count) throw new ConflictError('This order can no longer be refunded.');
      await walletService.refundOrder(tx, c.order, { amount: c.order.total, note: `Refund for order ${c.order.code} (${reasonLabel(c)})`, key: `refund:${c.orderId}`, caseId });
      if (itemReturned && c.returnPostage) await walletService.reimburseReturnPostage(tx, c.order, { amount: c.returnPostage, caseId });
      if (itemReturned) await releaseStock(tx, c.order.items, { reactivate: false });
      await tx.case.update({ where: { id: caseId }, data: { status: 'RESOLVED', resolution: 'FULL_REFUND', refundAmount: c.order.total, resolutionNote: note ?? null, resolvedAt: now, turn: null, turnDeadline: null, respondBy: null, ...(itemReturned ? { returnReceivedAt: c.returnReceivedAt ?? now } : {}) } });
      await tx.orderStatusHistory.create({ data: { orderId: c.orderId, status: 'REFUNDED', actor, notes: `${formatRupiah(c.order.total)} refunded to the buyer${itemReturned && c.returnPostage ? ` plus ${formatRupiah(c.returnPostage)} return postage` : ''}` } });
      await systemMessage(tx, caseId, `Resolved: full refund of ${formatRupiah(c.order.total)} to the buyer's refund balance.${note ? ` ${note}` : ''}`);
      return c;
    });

  const announceResolution = async (caseId) => {
    const c = await load(caseId);
    const outcome = {
      FULL_REFUND: `The buyer was refunded ${formatRupiah(c.refundAmount ?? c.order.total)}.`,
      PARTIAL_REFUND: `The buyer was refunded ${formatRupiah(c.refundAmount)} and the order was completed.`,
      REJECTED: 'The request was declined and the order continues.',
      WITHDRAWN: 'The buyer withdrew the request and the order continues.',
    }[c.resolution] ?? 'The request was closed.';
    for (const [userId, role] of [[c.order.buyerId, 'BUYER'], [c.order.sellerId, 'SELLER']]) {
      notify(userId, {
        type: 'CASE_RESOLVED',
        title: `Request for order ${c.order.code} closed`,
        message: outcome,
        link: caseLink(c, role),
        email: c.resolution === 'WITHDRAWN' ? undefined : {
          subject: `Update on order ${c.order.code}`,
          tag: `Order ${c.order.code}`,
          headline: 'Your request was resolved',
          paragraphs: [outcome, ...(c.resolutionNote ? [`Note from Spill the Bill: ${c.resolutionNote}`] : [])],
          buttonLabel: 'View details',
        },
      });
    }
    signal(c);
    return c;
  };

  const escalate = async (caseId, why) => {
    const { count } = await prisma.case.updateMany({ where: { id: caseId, status: { in: ['OPEN', 'RETURN_SHIPPED'] } }, data: { status: 'ESCALATED', escalatedAt: new Date(), turn: null, turnDeadline: null, respondBy: null } });
    if (!count) return false;
    await systemMessage(prisma, caseId, `${why} Spill the Bill will review this request and may ask both of you for more information here.`);
    const c = await load(caseId);
    notificationService.notifyAdmins({ type: 'ADMIN_CASE', title: `Case needs a decision (${c.type.toLowerCase()})`, message: `Order ${c.order.code}: ${why}`, link: `/admin/cases/${c.id}` });
    for (const [userId] of [[c.order.buyerId], [c.order.sellerId]]) {
      notify(userId, { type: 'CASE_ESCALATED', title: 'Spill the Bill is reviewing your request', message: `Order ${c.order.code}: we will decide within 2 business days and may ask you for details.`, link: `/cases/${c.id}` });
    }
    signal(c);
    return true;
  };

  // ── Seller decisions ──────────────────────────────────────────────────────

  const sellerDecide = async (sellerId, caseId, { decision, message, evidence: rawEvidence }) => {
    const c = await load(caseId);
    if (c.order.sellerId !== sellerId) throw new ForbiddenError('This request is not yours');
    if (!actionsFor(c, 'SELLER').includes(decision)) throw new BadRequestError('You cannot do that on this request now.');
    const note = message?.trim() ? maskContactInfo(message.trim().slice(0, 1000)) : null;
    if (['DECLINE', 'REJECT'].includes(decision) && (!note || note.length < 10)) throw new BadRequestError('Explain your decision to the buyer (at least 10 characters).');
    const evidence = parse(attachmentSchema, rawEvidence ?? []);
    // Rejecting a claim starts an appeal: Spill the Bill weighs both sides, so the seller must bring proof too.
    if (decision === 'REJECT' && c.reason !== 'NOT_RECEIVED' && !evidence.length) {
      throw new BadRequestError('Add your proof (packing video or photos of the item before shipping) so Spill the Bill can compare both sides.');
    }

    const claimed = await prisma.case.updateMany({ where: { id: caseId, status: 'OPEN', sellerDecision: null }, data: { sellerDecision: decision } });
    if (!claimed.count) throw new ConflictError('This request was already answered.');
    if (note) await prisma.caseMessage.create({ data: { caseId, senderId: sellerId, senderRole: 'SELLER', body: note, attachments: evidence } });

    try {
      await applySellerDecision(c, caseId, decision);
    } catch (err) {
      await prisma.case.updateMany({ where: { id: caseId, status: 'OPEN', sellerDecision: decision }, data: { sellerDecision: null } });
      throw err;
    }
    return get({ id: sellerId }, caseId);
  };

  const applySellerDecision = async (c, caseId, decision) => {
    switch (decision) {
      case 'APPROVE': {
        await orderService.cancelPaid(c.orderId, { reason: 'CASE_APPROVED', actor: 'SELLER', note: CANCEL_REASONS[c.reason], reactivate: true });
        await prisma.case.update({ where: { id: caseId }, data: { status: 'RESOLVED', resolution: 'FULL_REFUND', refundAmount: c.order.total, resolvedAt: new Date(), turn: null, turnDeadline: null, respondBy: null } });
        await systemMessage(prisma, caseId, `The seller approved the cancellation. ${formatRupiah(c.order.total)} was refunded to the buyer.`);
        await announceResolution(caseId);
        break;
      }
      case 'REFUND_NO_RETURN':
        await refundReturn(caseId, { actor: 'SELLER', note: 'The seller refunded without asking for the item back.', itemReturned: false });
        await announceResolution(caseId);
        break;
      case 'ACCEPT_RETURN': {
        const { holidays } = await settingsService.get();
        const returnShipBy = addBusinessDays(new Date(), RETURN_SHIP_BUSINESS_DAYS, holidays);
        await prisma.case.update({ where: { id: caseId }, data: { status: 'AWAITING_RETURN', returnShipBy, respondBy: null, turn: null, turnDeadline: null } });
        await systemMessage(prisma, caseId, `The seller accepted the return. Ship the item back before ${wib(returnShipBy)} and enter the tracking number. You will be refunded when the seller receives it.`);
        notify(c.order.buyerId, {
          type: 'CASE_RETURN_ACCEPTED',
          title: 'Return accepted — ship it back',
          message: `Send the item back for order ${c.order.code} before ${wib(returnShipBy)}.`,
          link: `/cases/${caseId}`,
          email: {
            subject: `Return accepted for order ${c.order.code}`,
            tag: `Order ${c.order.code}`,
            headline: 'Please ship the item back',
            paragraphs: ['The seller accepted your return. Pack the item, send it to the return address shown on the request page and enter the tracking number.', 'Keep the courier receipt — the postage is reimbursed when the return is completed.'],
            details: [['Ship before', wib(returnShipBy)], ['Return to', `${c.order.shipFromName}, ${c.order.shipFromAddress}`]],
            buttonLabel: 'Open request',
          },
        });
        signal(c);
        break;
      }
      case 'DECLINE':
      case 'REJECT':
        await escalate(
          caseId,
          decision === 'DECLINE'
            ? 'The seller declined the cancellation.'
            : 'The seller disputes this claim and added their own proof. Spill the Bill will compare the buyer\'s unboxing video with the seller\'s proof and the listing at the time of purchase.'
        );
        break;
      default:
        throw new BadRequestError('Unknown decision');
    }
  };

  // ── Return shipping ───────────────────────────────────────────────────────

  const shipReturn = async (buyerId, caseId, input) => {
    const data = parse(
      z.object({
        courier: z.string().trim().min(2).max(40),
        trackingNumber: z.string().trim().regex(/^[A-Za-z0-9-]{6,40}$/, 'Enter the tracking number from the courier receipt'),
        postage: z.number().int().min(0).max(MAX_RETURN_POSTAGE).default(0),
        receiptUrl: z.string().max(500).optional(),
      }),
      input
    );
    const c = await load(caseId);
    if (c.order.buyerId !== buyerId) throw new ForbiddenError('This request is not yours');
    const { count } = await prisma.case.updateMany({
      where: { id: caseId, status: 'AWAITING_RETURN' },
      data: { status: 'RETURN_SHIPPED', returnCourier: data.courier, returnTrackingNumber: data.trackingNumber.toUpperCase(), returnPostage: data.postage, returnShippedAt: new Date() },
    });
    if (!count) throw new ConflictError('This return is not waiting to be shipped.');
    await prisma.caseMessage.create({
      data: { caseId, senderId: buyerId, senderRole: 'BUYER', body: `I shipped the item back with ${data.courier}, tracking ${data.trackingNumber.toUpperCase()}${data.postage ? ` (postage ${formatRupiah(data.postage)})` : ''}.`, attachments: data.receiptUrl && /(^|\/)cases\//.test(data.receiptUrl) ? [data.receiptUrl] : [] },
    });
    notify(c.order.sellerId, {
      type: 'CASE_RETURN_SHIPPED',
      title: 'Return on its way',
      message: `The buyer shipped order ${c.order.code} back (${data.courier} ${data.trackingNumber.toUpperCase()}). Confirm when it arrives.`,
      link: `/cases/${caseId}`,
      email: {
        subject: `Return shipped for order ${c.order.code}`,
        tag: `Order ${c.order.code}`,
        headline: 'The item is on its way back to you',
        paragraphs: [`Confirm when you receive it. If you do not respond within ${RETURN_AUTO_REFUND_DAYS} days, the buyer is refunded automatically.`],
        details: [['Courier', data.courier], ['Tracking number', data.trackingNumber.toUpperCase()]],
        buttonLabel: 'Open request',
      },
    });
    signal(c);
    return get({ id: buyerId }, caseId);
  };

  const sellerReturnReceived = async (sellerId, caseId, { received, message }) => {
    const c = await load(caseId);
    if (c.order.sellerId !== sellerId) throw new ForbiddenError('This request is not yours');
    if (c.status !== 'RETURN_SHIPPED') throw new BadRequestError('This return is not on its way.');
    if (received) {
      await prisma.case.update({ where: { id: caseId }, data: { returnReceivedAt: new Date() } });
      await refundReturn(caseId, { actor: 'SELLER', note: 'The seller received the returned item.', itemReturned: true });
      await announceResolution(caseId);
    } else {
      const note = message?.trim();
      if (!note || note.length < 10) throw new BadRequestError('Describe the problem with the return (at least 10 characters).');
      await prisma.caseMessage.create({ data: { caseId, senderId: sellerId, senderRole: 'SELLER', body: maskContactInfo(note.slice(0, 1000)) } });
      await escalate(caseId, 'The seller reported a problem with the returned item.');
    }
    return get({ id: sellerId }, caseId);
  };

  const withdraw = async (buyerId, caseId) => {
    const c = await load(caseId);
    if (c.order.buyerId !== buyerId) throw new ForbiddenError('This request is not yours');
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.case.updateMany({ where: { id: caseId, status: { in: ['OPEN', 'ESCALATED', 'AWAITING_RETURN'] } }, data: { status: 'CLOSED', resolution: 'WITHDRAWN', resolvedAt: new Date(), turn: null, turnDeadline: null, respondBy: null } });
      if (!count) throw new ConflictError('This request can no longer be withdrawn.');
      await resumeOrderTimers(tx, c.order);
      await systemMessage(tx, caseId, 'The buyer withdrew this request. The order continues as normal.');
    });
    await announceResolution(caseId);
    return get({ id: buyerId }, caseId);
  };

  // ── Chat ──────────────────────────────────────────────────────────────────

  const postMessage = async (user, caseId, input) => {
    const data = parse(z.object({ body: z.string().trim().min(1, 'Write a message').max(2000), attachments: attachmentSchema, askParty: z.enum(['BUYER', 'SELLER']).optional() }), input);
    const c = await load(caseId);
    const role = roleOf(c, user);
    if (!role) throw new ForbiddenError('This request is not yours');
    if (!OPEN_CASE_STATUSES.includes(c.status)) throw new BadRequestError('This request is closed.');

    const now = new Date();
    const body = maskContactInfo(data.body);
    if (role === 'ADMIN') {
      await prisma.$transaction([
        prisma.caseMessage.create({ data: { caseId, senderId: user.id, senderRole: 'ADMIN', body, attachments: data.attachments } }),
        prisma.case.update({ where: { id: caseId }, data: data.askParty ? { turn: data.askParty, turnDeadline: addDays(now, TURN_DAYS) } : {} }),
      ]);
      const targets = data.askParty ? [data.askParty] : ['BUYER', 'SELLER'];
      for (const t of targets) {
        notify(t === 'BUYER' ? c.order.buyerId : c.order.sellerId, {
          type: 'CASE_MESSAGE',
          title: 'Message from Spill the Bill',
          message: `About order ${c.order.code}: ${body.slice(0, 140)}`,
          link: `/cases/${caseId}`,
          email: data.askParty ? { subject: `We need your reply about order ${c.order.code}`, tag: `Order ${c.order.code}`, headline: 'Spill the Bill asked you a question', paragraphs: [body, `Please reply within ${TURN_DAYS} days.`], buttonLabel: 'Reply' } : undefined,
        });
      }
    } else {
      // Turn-based: one message, then wait for the other side (or Spill the Bill).
      const { count } = await prisma.case.updateMany({
        where: { id: caseId, OR: [{ turn: null }, { turn: role }] },
        data: { turn: role === 'BUYER' ? 'SELLER' : 'BUYER', turnDeadline: addDays(now, TURN_DAYS) },
      });
      if (!count) throw new ConflictError('Please wait for the other side to reply.');
      await prisma.caseMessage.create({ data: { caseId, senderId: user.id, senderRole: role, body, attachments: data.attachments } });
      const other = role === 'BUYER' ? c.order.sellerId : c.order.buyerId;
      notify(other, { type: 'CASE_MESSAGE', title: 'New reply on your request', message: `Order ${c.order.code}: ${body.slice(0, 140)}`, link: `/cases/${caseId}` });
      if (c.status === 'ESCALATED') notificationService.notifyAdmins({ type: 'ADMIN_CASE', title: 'New reply on an escalated case', message: `Order ${c.order.code}`, link: `/admin/cases/${caseId}` });
    }
    signal(c);
    return get(user, caseId);
  };

  // ── Superadmin ────────────────────────────────────────────────────────────

  const resolveSchema = z.object({
    resolution: z.enum(['FULL_REFUND', 'PARTIAL_REFUND', 'REJECTED', 'REQUIRE_RETURN']),
    refundAmount: z.number().int().positive().optional(),
    note: z.string().trim().min(5, 'Explain the decision to both parties').max(1000),
  });

  const adminResolve = async (adminId, caseId, input) => {
    const data = parse(resolveSchema, input);
    const c = await load(caseId);
    if (!OPEN_CASE_STATUSES.includes(c.status)) throw new BadRequestError('This request is already closed.');
    const note = data.note;
    // Validate everything before writing anything, so a refused decision leaves no trace in the thread.
    if (c.type === 'CANCEL' && !['FULL_REFUND', 'REJECTED'].includes(data.resolution)) {
      throw new BadRequestError('For a cancellation, choose a full refund or reject the request.');
    }
    if (c.type === 'RETURN' && ['FULL_REFUND', 'PARTIAL_REFUND'].includes(data.resolution) && !IN_TRANSIT_STATUSES.includes(c.order.status)) {
      throw new ConflictError('This order can no longer be refunded.');
    }
    if (data.resolution === 'PARTIAL_REFUND' && (!data.refundAmount || data.refundAmount >= c.order.sellerEarnings)) {
      throw new BadRequestError(`A partial refund must be less than the seller's earnings for this order (${formatRupiah(c.order.sellerEarnings)}). Use a full refund instead.`);
    }
    if (data.resolution === 'REQUIRE_RETURN' && !['OPEN', 'ESCALATED'].includes(c.status)) {
      throw new BadRequestError('A return can only be required while the request is open.');
    }
    const decisionMessage = () => prisma.caseMessage.create({ data: { caseId, senderId: adminId, senderRole: 'ADMIN', body: `Decision: ${note}` } });

    if (c.type === 'CANCEL') {
      if (data.resolution === 'FULL_REFUND') {
        await orderService.cancelPaid(c.orderId, { reason: 'CASE_APPROVED', actor: 'ADMIN', note, reactivate: true });
        await prisma.case.update({ where: { id: caseId }, data: { status: 'RESOLVED', resolution: 'FULL_REFUND', refundAmount: c.order.total, resolutionNote: note, resolvedById: adminId, resolvedAt: new Date(), turn: null, turnDeadline: null } });
      } else if (data.resolution === 'REJECTED') {
        await prisma.$transaction(async (tx) => {
          await tx.case.update({ where: { id: caseId }, data: { status: 'RESOLVED', resolution: 'REJECTED', resolutionNote: note, resolvedById: adminId, resolvedAt: new Date(), turn: null, turnDeadline: null } });
          await resumeOrderTimers(tx, c.order);
        });
      }
      await decisionMessage();
      await announceResolution(caseId);
      return get({ id: adminId, role: 'ADMIN' }, caseId);
    }

    switch (data.resolution) {
      case 'FULL_REFUND':
        await refundReturn(caseId, { actor: 'ADMIN', note, itemReturned: !!c.returnShippedAt });
        await prisma.case.update({ where: { id: caseId }, data: { resolvedById: adminId } });
        break;
      case 'REQUIRE_RETURN': {
        const { holidays } = await settingsService.get();
        const returnShipBy = addBusinessDays(new Date(), RETURN_SHIP_BUSINESS_DAYS, holidays);
        await prisma.case.update({ where: { id: caseId }, data: { status: 'AWAITING_RETURN', returnShipBy, turn: null, turnDeadline: null } });
        await decisionMessage();
        notify(c.order.buyerId, { type: 'CASE_RETURN_ACCEPTED', title: 'Ship the item back', message: `Spill the Bill approved your return for order ${c.order.code}. Ship it back before ${wib(returnShipBy)}.`, link: `/cases/${caseId}`, email: { subject: `Please return the item for order ${c.order.code}`, headline: 'Ship the item back to get your refund', paragraphs: [note, `Ship it before ${wib(returnShipBy)} and enter the tracking number on the request page.`], buttonLabel: 'Open request' } });
        notify(c.order.sellerId, { type: 'CASE_UPDATE', title: 'Return approved by Spill the Bill', message: `The buyer will send order ${c.order.code} back. Confirm when you receive it.`, link: `/cases/${caseId}` });
        signal(c);
        return get({ id: adminId, role: 'ADMIN' }, caseId);
      }
      case 'PARTIAL_REFUND': {
        // The partial refund comes out of the seller's earnings; the platform fee is unchanged.
        const amount = data.refundAmount;
        await prisma.$transaction(async (tx) => {
          const now = new Date();
          const { count } = await tx.order.updateMany({ where: { id: c.orderId, status: { in: IN_TRANSIT_STATUSES } }, data: { status: 'COMPLETED', completedAt: now, releasedAt: now, autoCompleteAt: null, refundedAmount: amount, refundedAt: now } });
          if (!count) throw new ConflictError('This order can no longer be changed.');
          await walletService.refundOrder(tx, c.order, { amount, note: `Partial refund for order ${c.order.code}`, key: `refund:${c.orderId}`, caseId });
          await walletService.releaseOrder(tx, c.order, { amount: c.order.sellerEarnings - amount, note: `Order ${c.order.code}: earnings ${formatRupiah(c.order.sellerEarnings)} − partial refund ${formatRupiah(amount)}` });
          await tx.case.update({ where: { id: caseId }, data: { status: 'RESOLVED', resolution: 'PARTIAL_REFUND', refundAmount: amount, resolutionNote: note, resolvedById: adminId, resolvedAt: now, turn: null, turnDeadline: null } });
          for (const i of c.order.items) {
            if (i.productId) await tx.product.updateMany({ where: { id: i.productId }, data: { soldCount: { increment: i.quantity } } });
          }
          await tx.orderStatusHistory.create({ data: { orderId: c.orderId, status: 'COMPLETED', actor: 'ADMIN', notes: `Partial refund of ${formatRupiah(amount)} to the buyer; order completed` } });
        });
        break;
      }
      case 'REJECTED':
        await prisma.$transaction(async (tx) => {
          await tx.case.update({ where: { id: caseId }, data: { status: 'RESOLVED', resolution: 'REJECTED', resolutionNote: note, resolvedById: adminId, resolvedAt: new Date(), turn: null, turnDeadline: null } });
          await resumeOrderTimers(tx, c.order);
        });
        break;
      default:
        throw new BadRequestError('Unknown resolution');
    }
    await decisionMessage();
    await announceResolution(caseId);
    return get({ id: adminId, role: 'ADMIN' }, caseId);
  };

  const listMine = async (userId) => {
    const rows = await prisma.case.findMany({
      where: { order: { OR: [{ buyerId: userId }, { sellerId: userId }] } },
      include: { order: { select: { id: true, code: true, buyerId: true, sellerId: true, items: { select: { productName: true, productImage: true }, take: 1 } } } },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    return rows.map((c) => ({
      id: c.id, type: c.type, status: c.status, reason: c.reason, turn: c.turn, createdAt: c.createdAt, updatedAt: c.updatedAt, resolution: c.resolution,
      role: c.order.buyerId === userId ? 'BUYER' : 'SELLER', order: { id: c.order.id, code: c.order.code, item: c.order.items[0]?.productName, image: c.order.items[0]?.productImage },
    }));
  };

  const adminList = async ({ status = 'OPEN_ALL', page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const where = status === 'OPEN_ALL' ? { status: { in: OPEN_CASE_STATUSES } } : status === 'ALL' ? {} : { status };
    const [rows, total, escalated] = await Promise.all([
      prisma.case.findMany({
        where,
        include: { order: { select: { id: true, code: true, total: true, buyer: { select: { username: true } }, seller: { select: { username: true } } } } },
        orderBy: [{ escalatedAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
        skip: (Math.max(1, Number(page) || 1) - 1) * take,
        take,
      }),
      prisma.case.count({ where }),
      prisma.case.count({ where: { status: 'ESCALATED' } }),
    ]);
    return { items: rows, total, escalated };
  };

  // ── Timers ────────────────────────────────────────────────────────────────

  const runDeadlines = async (now = new Date()) => {
    let n = 0;
    const noResponse = await prisma.case.findMany({ where: { status: 'OPEN', sellerDecision: null, respondBy: { lt: now } }, select: { id: true } });
    for (const c of noResponse) if (await escalate(c.id, 'The seller did not respond in time.')) n += 1;

    const quietTurns = await prisma.case.findMany({ where: { status: { in: ['OPEN', 'ESCALATED'] }, turn: { not: null }, turnDeadline: { lt: now } }, select: { id: true, status: true, turn: true } });
    for (const c of quietTurns) {
      if (c.status === 'OPEN') {
        if (await escalate(c.id, `The ${c.turn.toLowerCase()} did not reply within ${TURN_DAYS} days.`)) n += 1;
      } else {
        await prisma.case.update({ where: { id: c.id }, data: { turn: null, turnDeadline: null } });
        await systemMessage(prisma, c.id, `The ${c.turn.toLowerCase()} did not reply within ${TURN_DAYS} days. Spill the Bill will decide with the information available.`);
      }
    }

    const notShipped = await prisma.case.findMany({ where: { status: 'AWAITING_RETURN', returnShipBy: { lt: now } }, include: { order: true } });
    for (const c of notShipped) {
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.case.updateMany({ where: { id: c.id, status: 'AWAITING_RETURN' }, data: { status: 'CLOSED', resolution: 'REJECTED', resolutionNote: 'The item was not shipped back in time.', resolvedAt: now } });
        if (!count) return;
        await resumeOrderTimers(tx, c.order);
        await systemMessage(tx, c.id, 'The item was not shipped back in time, so the return was closed and the order continues.');
      });
      await announceResolution(c.id);
      n += 1;
    }

    const autoRefund = await prisma.case.findMany({ where: { status: 'RETURN_SHIPPED', returnShippedAt: { lt: addDays(now, -RETURN_AUTO_REFUND_DAYS) } }, select: { id: true } });
    for (const c of autoRefund) {
      try {
        await refundReturn(c.id, { actor: 'SYSTEM', note: `The seller did not respond within ${RETURN_AUTO_REFUND_DAYS} days of the return being shipped.`, itemReturned: true });
        await announceResolution(c.id);
        n += 1;
      } catch (err) {
        logger.warn({ caseId: c.id, err: { message: err.message } }, 'Auto refund failed');
      }
    }
    return n;
  };

  return { open, get, sellerDecide, shipReturn, sellerReturnReceived, withdraw, postMessage, adminResolve, listMine, adminList, runDeadlines, CANCEL_REASONS, RETURN_REASONS };
};
