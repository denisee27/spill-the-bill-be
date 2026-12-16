import { z } from 'zod';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { findContactInfo } from '../domain/contact-filter.js';
import { addDays } from '../domain/time.js';
import { REVIEW_WINDOW_DAYS } from '../domain/order-state.js';

const media = z.array(z.string().max(500).regex(/(^|\/)reviews\/[\w-]+\.webp$/i, 'Invalid photo')).max(4).default([]);
const comment = z.string().trim().max(1000).optional().transform((v) => v || null);

const submitSchema = z.object({
  seller: z.object({ rating: z.number().int().min(1).max(5), comment }),
  items: z.array(z.object({ orderItemId: z.string().uuid(), rating: z.number().int().min(1).max(5), comment, media })).min(1),
});

/** One review form per completed order: a rating for each item and one for the seller. Final once sent. */
export const makeReviewService = ({ prisma, notificationService }) => {
  const submit = async (buyerId, orderId, input) => {
    const r = submitSchema.safeParse(input);
    if (!r.success) throw new BadRequestError(r.error.errors.map((e) => e.message).join(', '));
    const data = r.data;
    for (const text of [data.seller.comment, ...data.items.map((i) => i.comment)]) {
      const kind = findContactInfo(text);
      if (kind) throw new BadRequestError(`Please remove the ${kind} from your review.`);
    }
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true, sellerReview: true, buyer: { select: { username: true } } } });
    if (!order) throw new NotFoundError('Order not found');
    if (order.buyerId !== buyerId) throw new ForbiddenError('This is not your order');
    if (order.status !== 'COMPLETED' || !order.completedAt) throw new BadRequestError('You can review an order after it is completed.');
    if (addDays(order.completedAt, REVIEW_WINDOW_DAYS) < new Date()) throw new BadRequestError(`Reviews can be written within ${REVIEW_WINDOW_DAYS} days of completion.`);
    if (order.sellerReview) throw new ConflictError('You already reviewed this order.');
    const itemIds = new Set(order.items.map((i) => i.id));
    if (data.items.length !== order.items.length || data.items.some((i) => !itemIds.has(i.orderItemId))) throw new BadRequestError('Rate every item in the order.');

    await prisma.$transaction(async (tx) => {
      await tx.sellerReview.create({ data: { orderId, buyerId, sellerId: order.sellerId, rating: data.seller.rating, comment: data.seller.comment } });
      for (const i of data.items) {
        const item = order.items.find((x) => x.id === i.orderItemId);
        await tx.productReview.create({ data: { orderId, orderItemId: i.orderItemId, productId: item.productId, buyerId, sellerId: order.sellerId, rating: i.rating, comment: i.comment, media: i.media } });
      }
    });
    notificationService.notify(order.sellerId, {
      type: 'REVIEW_NEW',
      title: `New ${data.seller.rating}★ review`,
      message: `@${order.buyer.username} reviewed order ${order.code}.`,
      link: `/sales/${orderId}`,
    });
    return { reviewed: true };
  };

  const shapeBuyer = (b) => ({ username: b.username, name: b.name, avatarUrl: b.avatarUrl });

  const forProduct = async (productId, { page = 1, limit = 10 } = {}) => {
    const take = Math.min(50, Number(limit) || 10);
    const where = { productId };
    const [rows, total, agg] = await Promise.all([
      prisma.productReview.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (Math.max(1, Number(page) || 1) - 1) * take, take, include: { buyer: { select: { username: true, name: true, avatarUrl: true } } } }),
      prisma.productReview.count({ where }),
      prisma.productReview.aggregate({ where, _avg: { rating: true } }),
    ]);
    return { items: rows.map((r) => ({ id: r.id, rating: r.rating, comment: r.comment, media: r.media, createdAt: r.createdAt, buyer: shapeBuyer(r.buyer) })), total, average: agg._avg.rating ? Math.round(agg._avg.rating * 10) / 10 : null };
  };

  /** Seller reviews for a public profile, with the item each review was about. */
  const forSeller = async (username, { page = 1, limit = 20 } = {}) => {
    const seller = await prisma.user.findUnique({ where: { username: String(username).toLowerCase() }, select: { id: true } });
    if (!seller) throw new NotFoundError('Profile not found');
    const take = Math.min(50, Number(limit) || 20);
    const where = { sellerId: seller.id };
    const [rows, total, dist] = await Promise.all([
      prisma.sellerReview.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (Math.max(1, Number(page) || 1) - 1) * take,
        take,
        include: { buyer: { select: { username: true, name: true, avatarUrl: true } }, order: { select: { items: { select: { productName: true, productImage: true }, take: 1 }, productReviews: { select: { media: true, comment: true, rating: true } } } } },
      }),
      prisma.sellerReview.count({ where }),
      prisma.sellerReview.groupBy({ by: ['rating'], where, _count: true }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id, rating: r.rating, comment: r.comment, createdAt: r.createdAt, buyer: shapeBuyer(r.buyer),
        item: r.order.items[0] ? { name: r.order.items[0].productName, image: r.order.items[0].productImage } : null,
        photos: r.order.productReviews.flatMap((p) => p.media).slice(0, 4),
      })),
      total,
      distribution: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, dist.find((d) => d.rating === n)?._count ?? 0])),
    };
  };

  return { submit, forProduct, forSeller };
};
