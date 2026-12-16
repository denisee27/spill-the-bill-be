import { BadRequestError, ForbiddenError, NotFoundError, AppError } from '../errors/http-errors.js';
import {
  ACTIVE_OFFER_STATUSES,
  PENDING_OFFER_STATUSES,
  OFFER_TTL_DAYS,
  OfferRuleError,
  allowedActions,
  applyRejection,
  assertAllowed,
  isLocked,
  minimumOffer,
  OFFER_MAX_DISCOUNT_PERCENT,
  validateCounter,
  validateNewOffer,
} from '../domain/offer-rules.js';
import { formatRupiah } from '../domain/money.js';
import { addDays } from '../domain/time.js';

const OFFER_INCLUDE = {
  product: {
    select: {
      id: true, slug: true, name: true, price: true, status: true, stock: true, negotiable: true, sellerId: true,
      media: { where: { type: 'IMAGE', status: 'READY' }, orderBy: { sortOrder: 'asc' }, take: 1, select: { posterUrl: true, url: true } },
    },
  },
  buyer: { select: { id: true, username: true, name: true, avatarUrl: true } },
  seller: { select: { id: true, username: true, name: true, avatarUrl: true } },
};

const rethrowRule = (err) => {
  if (err instanceof OfferRuleError) throw new BadRequestError(err.message);
  throw err;
};

export const makeOfferService = ({ prisma, notificationService, accountService }) => {
  const notify = (...a) => notificationService.notify(...a);

  const lastBuyerAmount = async (tx, offerId) => {
    const ev = await tx.offerEvent.findFirst({ where: { offerId, actor: 'BUYER', action: { in: ['OFFER', 'COUNTER'] } }, orderBy: { createdAt: 'desc' } });
    return ev?.amount ?? 0;
  };

  const shape = (o, viewerId) => {
    const role = o.buyerId === viewerId ? 'BUYER' : 'SELLER';
    return {
      id: o.id,
      status: o.status,
      amount: o.amount,
      listPrice: o.product?.price ?? o.listPriceAtStart,
      listPriceAtStart: o.listPriceAtStart,
      dealPrice: o.status === 'ACCEPTED' ? Math.min(o.amount, o.product?.price ?? o.amount) : null,
      counterCount: o.counterCount,
      expiresAt: o.expiresAt,
      acceptedAt: o.acceptedAt,
      closedAt: o.closedAt,
      closeReason: o.closeReason,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      role,
      actions: allowedActions(o, role),
      product: o.product && {
        id: o.product.id, slug: o.product.slug, name: o.product.name, price: o.product.price, status: o.product.status,
        image: o.product.media?.[0]?.posterUrl ?? o.product.media?.[0]?.url ?? null,
      },
      buyer: o.buyer,
      seller: o.seller,
      events: o.events?.map((e) => ({ id: e.id, actor: e.actor, action: e.action, amount: e.amount, note: e.note, createdAt: e.createdAt })),
    };
  };

  /** What the product page needs to show the viewer's negotiation state. */
  const viewerContext = async (viewerId, product) => {
    const [offer, limit] = await Promise.all([
      prisma.offer.findFirst({ where: { productId: product.id, buyerId: viewerId }, orderBy: { createdAt: 'desc' }, include: OFFER_INCLUDE }),
      prisma.offerLimit.findUnique({ where: { buyerId_productId: { buyerId: viewerId, productId: product.id } } }),
    ]);
    const active = offer && ACTIVE_OFFER_STATUSES.includes(offer.status) ? offer : null;
    const locked = isLocked(limit);
    return {
      offer: offer ? shape(offer, viewerId) : null,
      dealPrice: active?.status === 'ACCEPTED' ? Math.min(active.amount, product.price) : null,
      offerLockedUntil: locked ? limit.lockedUntil : null,
      canOffer: product.negotiable && product.status === 'ACTIVE' && !active && !locked,
      minimumOffer: minimumOffer(product.price),
      maxDiscountPercent: OFFER_MAX_DISCOUNT_PERCENT,
    };
  };

  /** Accepted deal for checkout pricing, or null. */
  const dealFor = async (buyerId, productId, client = prisma) =>
    client.offer.findFirst({ where: { buyerId, productId, status: 'ACCEPTED' }, select: { id: true, amount: true } });

  const create = async (buyerId, productId, rawAmount) => {
    const amount = Number(rawAmount);
    const buyer = await accountService.getUser(buyerId);
    accountService.assertActive(buyer);

    const offer = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${productId} FOR UPDATE`;
      const product = await tx.product.findUnique({ where: { id: productId }, include: { seller: { select: { isSuspended: true } } } });
      if (!product || product.status !== 'ACTIVE' || product.seller.isSuspended) throw new NotFoundError('This listing is not available');
      if (product.sellerId === buyerId) throw new BadRequestError('You cannot negotiate on your own listing.');
      if (!product.negotiable) throw new BadRequestError('This item is not negotiable.');
      if (product.stock < 1) throw new BadRequestError('This item is sold out.');

      const limit = await tx.offerLimit.findUnique({ where: { buyerId_productId: { buyerId, productId } } });
      if (isLocked(limit)) {
        throw new AppError(`The seller declined your last 3 prices. You can negotiate again after ${limit.lockedUntil.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })} WIB.`, 429);
      }
      const active = await tx.offer.findFirst({ where: { productId, buyerId, status: { in: ACTIVE_OFFER_STATUSES } } });
      if (active) throw new BadRequestError(active.status === 'ACCEPTED' ? 'You already have a deal on this item — check out to buy it.' : 'You already have an open negotiation on this item.');
      try {
        validateNewOffer({ amount, listPrice: product.price });
      } catch (e) {
        rethrowRule(e);
      }

      const created = await tx.offer.create({
        data: {
          productId, buyerId, sellerId: product.sellerId, status: 'PENDING_SELLER', amount, listPriceAtStart: product.price,
          expiresAt: addDays(new Date(), OFFER_TTL_DAYS),
          events: { create: { actor: 'BUYER', action: 'OFFER', amount } },
        },
        include: OFFER_INCLUDE,
      });
      return created;
    });

    notify(offer.sellerId, {
      type: 'OFFER_NEW',
      title: `New negotiation: ${formatRupiah(amount)}`,
      message: `@${offer.buyer.username} wants to pay ${formatRupiah(amount)} for "${offer.product.name}" (your price ${formatRupiah(offer.product.price)}).`,
      link: `/offers/${offer.id}`,
      email: {
        subject: 'A buyer wants to negotiate',
        headline: `${formatRupiah(amount)} proposed for ${offer.product.name}`,
        paragraphs: [`@${offer.buyer.username} wants to negotiate on your listing. Accept the price, decline it, or send a counter price. The negotiation expires in ${OFFER_TTL_DAYS} days if you do not reply.`],
        details: [['Item', offer.product.name], ['Your price', formatRupiah(offer.product.price)], ['Their price', formatRupiah(amount)]],
        buttonLabel: 'Reply',
      },
    });
    notificationService.signal(offer.sellerId, 'offer:updated', { offerId: offer.id });
    return shape(offer, buyerId);
  };

  const respond = async (userId, offerId, action, rawAmount) => {
    const amount = rawAmount != null ? Number(rawAmount) : undefined;
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Offer" WHERE id = ${offerId} FOR UPDATE`;
      const offer = await tx.offer.findUnique({ where: { id: offerId }, include: OFFER_INCLUDE });
      if (!offer) throw new NotFoundError('Negotiation not found');
      const actor = offer.buyerId === userId ? 'BUYER' : offer.sellerId === userId ? 'SELLER' : null;
      if (!actor) throw new ForbiddenError('This is not your negotiation');
      if (PENDING_OFFER_STATUSES.includes(offer.status) && offer.expiresAt && offer.expiresAt < new Date()) {
        throw new BadRequestError('This negotiation has expired.');
      }
      try {
        assertAllowed(offer, actor, action);
      } catch (e) {
        rethrowRule(e);
      }
      const now = new Date();
      let data;
      let event;
      switch (action) {
        case 'ACCEPT': {
          if (offer.product.status !== 'ACTIVE' || offer.product.stock < 1) throw new BadRequestError('This item is no longer available.');
          data = { status: 'ACCEPTED', acceptedAt: now, expiresAt: null };
          event = { actor, action: 'ACCEPT', amount: offer.amount };
          break;
        }
        case 'REJECT': {
          data = { status: 'REJECTED', closedAt: now, closeReason: 'Declined by the seller', expiresAt: null };
          event = { actor, action: 'REJECT', amount: offer.amount };
          const limit = await tx.offerLimit.findUnique({ where: { buyerId_productId: { buyerId: offer.buyerId, productId: offer.productId } } });
          const next = applyRejection(limit, now);
          await tx.offerLimit.upsert({
            where: { buyerId_productId: { buyerId: offer.buyerId, productId: offer.productId } },
            update: { rejectCount: next.rejectCount, lockedUntil: next.lockedUntil },
            create: { buyerId: offer.buyerId, productId: offer.productId, rejectCount: next.rejectCount, lockedUntil: next.lockedUntil },
          });
          break;
        }
        case 'COUNTER': {
          try {
            validateCounter({ actor, offer: { ...offer, lastBuyerAmount: await lastBuyerAmount(tx, offer.id) }, amount, listPrice: offer.product.price });
          } catch (e) {
            rethrowRule(e);
          }
          data = { status: actor === 'SELLER' ? 'PENDING_BUYER' : 'PENDING_SELLER', amount, counterCount: { increment: 1 }, expiresAt: addDays(now, OFFER_TTL_DAYS) };
          event = { actor, action: 'COUNTER', amount };
          break;
        }
        case 'END':
          data = { status: 'ENDED', closedAt: now, closeReason: 'The buyer ended the negotiation', expiresAt: null };
          event = { actor, action: 'END', amount: offer.amount };
          break;
        case 'CANCEL':
          data = { status: 'CANCELLED', closedAt: now, closeReason: actor === 'SELLER' ? 'The seller withdrew the deal' : 'The buyer cancelled the deal', expiresAt: null };
          event = { actor, action: 'CANCEL', amount: offer.amount };
          break;
        default:
          throw new BadRequestError('Unknown action');
      }
      const updated = await tx.offer.update({ where: { id: offerId }, data: { ...data, events: { create: event } }, include: OFFER_INCLUDE });
      return { offer: updated, actor };
    });

    const { offer, actor } = result;
    const other = actor === 'BUYER' ? offer.sellerId : offer.buyerId;
    const item = offer.product.name;
    const link = `/offers/${offer.id}`;
    const messages = {
      ACCEPT: actor === 'SELLER'
        ? { type: 'OFFER_ACCEPTED', title: 'Price accepted', message: `The seller accepted ${formatRupiah(offer.amount)} for "${item}". Check out before someone else buys it.`, email: { subject: 'Your price was accepted', headline: `Deal! ${formatRupiah(offer.amount)} for ${item}`, paragraphs: ['The seller accepted your price. The item is not reserved — the first person to pay gets it, so check out soon.'], buttonLabel: 'Buy now' } }
        : { type: 'OFFER_ACCEPTED', title: 'Counter price accepted', message: `@${offer.buyer.username} accepted ${formatRupiah(offer.amount)} for "${item}". You will be notified when they pay.`, email: { subject: 'Your counter price was accepted', headline: `Deal agreed at ${formatRupiah(offer.amount)}`, paragraphs: [`@${offer.buyer.username} accepted your counter price for "${item}". We will let you know as soon as they pay.`] } },
      REJECT: { type: 'OFFER_REJECTED', title: 'Price declined', message: `The seller declined your price of ${formatRupiah(offer.amount)} for "${item}".`, email: { subject: 'Your price was declined', headline: 'The seller declined your price', paragraphs: [`Your price of ${formatRupiah(offer.amount)} for "${item}" was declined. You can negotiate again or buy it at the listed price.`], buttonLabel: 'View item' } },
      COUNTER: actor === 'SELLER'
        ? { type: 'OFFER_COUNTER', title: `Counter price: ${formatRupiah(offer.amount)}`, message: `The seller countered with ${formatRupiah(offer.amount)} for "${item}".`, email: { subject: 'You received a counter price', headline: `The seller suggests ${formatRupiah(offer.amount)}`, paragraphs: [`For "${item}". Accept it, counter again, or end the negotiation. It expires in ${OFFER_TTL_DAYS} days.`], buttonLabel: 'Reply' } }
        : { type: 'OFFER_COUNTER', title: `Counter price: ${formatRupiah(offer.amount)}`, message: `@${offer.buyer.username} countered with ${formatRupiah(offer.amount)} for "${item}".`, email: { subject: 'You received a counter price', headline: `@${offer.buyer.username} suggests ${formatRupiah(offer.amount)}`, paragraphs: [`For "${item}". Accept or decline${offer.counterCount < 3 ? ', or counter again' : ''}.`], buttonLabel: 'Reply' } },
      END: { type: 'OFFER_ENDED', title: 'Negotiation ended', message: `@${offer.buyer.username} ended the negotiation for "${item}".` },
      CANCEL: { type: 'OFFER_CANCELLED', title: 'Deal cancelled', message: `${actor === 'SELLER' ? 'The seller' : `@${offer.buyer.username}`} cancelled the agreed price for "${item}".`, email: { subject: 'A deal was cancelled', headline: 'The agreed price was cancelled', paragraphs: [`The deal of ${formatRupiah(offer.amount)} for "${item}" was cancelled by the ${actor === 'SELLER' ? 'seller' : 'buyer'}.`] } },
    };
    notify(other, { ...messages[action], link });
    notificationService.signal(offer.buyerId, 'offer:updated', { offerId: offer.id });
    notificationService.signal(offer.sellerId, 'offer:updated', { offerId: offer.id });
    return shape(offer, userId);
  };

  const list = async (userId, { role = 'buying', status, page = 1, limit = 20 } = {}) => {
    const take = Math.min(50, Number(limit) || 20);
    const where = {
      ...(role === 'selling' ? { sellerId: userId } : { buyerId: userId }),
      ...(status === 'active' ? { status: { in: ACTIVE_OFFER_STATUSES } } : status === 'closed' ? { status: { notIn: ACTIVE_OFFER_STATUSES } } : {}),
    };
    const [rows, total, needsReply] = await Promise.all([
      prisma.offer.findMany({ where, include: OFFER_INCLUDE, orderBy: { updatedAt: 'desc' }, skip: (Math.max(1, Number(page) || 1) - 1) * take, take }),
      prisma.offer.count({ where }),
      prisma.offer.count({ where: role === 'selling' ? { sellerId: userId, status: 'PENDING_SELLER' } : { buyerId: userId, status: 'PENDING_BUYER' } }),
    ]);
    return { items: rows.map((o) => shape(o, userId)), total, needsReply };
  };

  const get = async (userId, offerId) => {
    const o = await prisma.offer.findUnique({ where: { id: offerId }, include: { ...OFFER_INCLUDE, events: { orderBy: { createdAt: 'asc' } } } });
    if (!o) throw new NotFoundError('Negotiation not found');
    if (o.buyerId !== userId && o.sellerId !== userId) throw new ForbiddenError('This is not your negotiation');
    const shaped = shape(o, userId);
    if (o.status === 'PENDING_BUYER') shaped.counterFloor = (await lastBuyerAmount(prisma, o.id)) + 1;
    return shaped;
  };

  /** Close offers on a listing that can no longer be bought (or no longer negotiable). */
  const closeOffersForProduct = async (productId, reason, { pendingOnly = false, exceptOfferIds = [] } = {}) => {
    const offers = await prisma.offer.findMany({
      where: { productId, status: { in: pendingOnly ? PENDING_OFFER_STATUSES : ACTIVE_OFFER_STATUSES }, id: { notIn: exceptOfferIds } },
      include: OFFER_INCLUDE,
    });
    for (const o of offers) {
      const { count } = await prisma.offer.updateMany({
        where: { id: o.id, status: o.status },
        data: { status: 'CANCELLED', closedAt: new Date(), closeReason: reason, expiresAt: null },
      });
      if (!count) continue;
      await prisma.offerEvent.create({ data: { offerId: o.id, actor: 'SYSTEM', action: 'CANCEL', note: reason } });
      notify(o.buyerId, { type: 'OFFER_CANCELLED', title: 'Negotiation closed', message: `Your negotiation on "${o.product.name}" was closed: ${reason}`, link: `/offers/${o.id}` });
    }
    return offers.length;
  };

  /** Mark deals used in a paid checkout (called inside the payment transaction). */
  const markPaid = async (tx, offerIds) => {
    if (!offerIds.length) return;
    await tx.offer.updateMany({ where: { id: { in: offerIds }, status: 'ACCEPTED' }, data: { status: 'COMPLETED', closedAt: new Date(), closeReason: 'Paid' } });
    await tx.offerEvent.createMany({ data: offerIds.map((offerId) => ({ offerId, actor: 'SYSTEM', action: 'PAID' })) });
  };

  const expireDue = async (now = new Date()) => {
    const due = await prisma.offer.findMany({ where: { status: { in: PENDING_OFFER_STATUSES }, expiresAt: { lt: now } }, include: OFFER_INCLUDE, take: 200 });
    for (const o of due) {
      const { count } = await prisma.offer.updateMany({ where: { id: o.id, status: o.status }, data: { status: 'EXPIRED', closedAt: now, closeReason: 'No reply within 7 days', expiresAt: null } });
      if (!count) continue;
      await prisma.offerEvent.create({ data: { offerId: o.id, actor: 'SYSTEM', action: 'EXPIRE' } });
      const msg = { type: 'OFFER_EXPIRED', title: 'Negotiation expired', message: `The negotiation on "${o.product.name}" expired without a reply.`, link: `/offers/${o.id}` };
      notify(o.buyerId, msg);
      notify(o.sellerId, msg);
    }
    return due.length;
  };

  return { viewerContext, dealFor, create, respond, list, get, closeOffersForProduct, markPaid, expireDue };
};
