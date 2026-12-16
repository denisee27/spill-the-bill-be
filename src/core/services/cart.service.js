import { BadRequestError, NotFoundError } from '../errors/http-errors.js';
import { effectiveUnitPrice } from '../domain/money.js';

/** Multi-seller cart. Prices are always recomputed: list price, or the buyer's accepted deal when lower. */
export const makeCartService = ({ prisma }) => {
  const getOrCreateCart = (userId) => prisma.cart.upsert({ where: { userId }, update: {}, create: { userId } });

  const availability = (p, quantity, userId) => {
    if (!p || p.status === 'REMOVED' || p.seller.isSuspended) return 'This item is no longer available';
    if (p.sellerId === userId) return 'This is your own listing';
    if (p.status === 'SOLD_OUT' || p.stock < 1) return 'Sold out';
    if (p.status !== 'ACTIVE') return 'The seller is not selling this right now';
    if (p.stock < quantity) return `Only ${p.stock} left`;
    return null;
  };

  const get = async (userId) => {
    const cart = await getOrCreateCart(userId);
    const items = await prisma.cartItem.findMany({
      where: { cartId: cart.id },
      orderBy: { createdAt: 'desc' },
      include: {
        product: {
          include: {
            media: { where: { type: 'IMAGE', status: 'READY' }, orderBy: { sortOrder: 'asc' }, take: 1 },
            seller: { select: { id: true, username: true, name: true, avatarUrl: true, isSuspended: true } },
          },
        },
      },
    });
    const deals = await prisma.offer.findMany({
      where: { buyerId: userId, status: 'ACCEPTED', productId: { in: items.map((i) => i.productId) } },
      select: { id: true, productId: true, amount: true },
    });
    const dealBy = new Map(deals.map((d) => [d.productId, d]));

    const groups = new Map();
    for (const item of items) {
      const p = item.product;
      const deal = dealBy.get(p.id);
      const unitPrice = effectiveUnitPrice(p.price, deal?.amount);
      const line = {
        id: item.id,
        productId: p.id,
        slug: p.slug,
        name: p.name,
        size: p.size,
        condition: p.condition,
        image: p.media[0]?.posterUrl ?? p.media[0]?.url ?? null,
        listPrice: p.price,
        unitPrice,
        dealOfferId: deal && unitPrice < p.price ? deal.id : null,
        quantity: item.quantity,
        stock: p.stock,
        freeShipping: p.freeShipping,
        weightGrams: p.weightGrams,
        unavailableReason: availability(p, item.quantity, userId),
      };
      if (!groups.has(p.sellerId)) groups.set(p.sellerId, { seller: { id: p.seller.id, username: p.seller.username, name: p.seller.name, avatarUrl: p.seller.avatarUrl }, items: [] });
      groups.get(p.sellerId).items.push(line);
    }
    const sellers = [...groups.values()].map((g) => ({
      ...g,
      subtotal: g.items.filter((i) => !i.unavailableReason).reduce((s, i) => s + i.unitPrice * i.quantity, 0),
      allFreeShipping: g.items.every((i) => i.freeShipping),
    }));
    return {
      sellers,
      itemCount: items.reduce((s, i) => s + i.quantity, 0),
      subtotal: sellers.reduce((s, g) => s + g.subtotal, 0),
    };
  };

  const add = async (userId, productId, quantity = 1) => {
    const qty = Math.max(1, Math.min(99, Number(quantity) || 1));
    const p = await prisma.product.findUnique({ where: { id: productId }, include: { seller: { select: { isSuspended: true } } } });
    if (!p) throw new NotFoundError('Item not found');
    const cart = await getOrCreateCart(userId);
    const existing = await prisma.cartItem.findUnique({ where: { cartId_productId: { cartId: cart.id, productId } } });
    const nextQty = (existing?.quantity ?? 0) + qty;
    const problem = availability(p, Math.min(nextQty, p.stock || 1), userId);
    if (problem) throw new BadRequestError(problem);
    if (nextQty > p.stock) throw new BadRequestError(existing ? 'It is already in your bag.' : `Only ${p.stock} left`);
    await prisma.cartItem.upsert({
      where: { cartId_productId: { cartId: cart.id, productId } },
      update: { quantity: nextQty },
      create: { cartId: cart.id, productId, quantity: qty },
    });
    return get(userId);
  };

  const update = async (userId, itemId, quantity) => {
    const cart = await getOrCreateCart(userId);
    const item = await prisma.cartItem.findFirst({ where: { id: itemId, cartId: cart.id }, include: { product: true } });
    if (!item) throw new NotFoundError('Item not in your bag');
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1) throw new BadRequestError('Quantity must be at least 1');
    if (qty > item.product.stock) throw new BadRequestError(`Only ${item.product.stock} left`);
    await prisma.cartItem.update({ where: { id: itemId }, data: { quantity: qty } });
    return get(userId);
  };

  const remove = async (userId, itemId) => {
    const cart = await getOrCreateCart(userId);
    await prisma.cartItem.deleteMany({ where: { id: itemId, cartId: cart.id } });
    return get(userId);
  };

  const count = async (userId) => {
    const cart = await prisma.cart.findUnique({ where: { userId }, select: { id: true } });
    if (!cart) return 0;
    const agg = await prisma.cartItem.aggregate({ where: { cartId: cart.id }, _sum: { quantity: true } });
    return agg._sum.quantity ?? 0;
  };

  /** Remove bought products from the buyer's cart (after payment). */
  const removeProducts = async (client, userId, productIds) => {
    const cart = await client.cart.findUnique({ where: { userId }, select: { id: true } });
    if (cart && productIds.length) await client.cartItem.deleteMany({ where: { cartId: cart.id, productId: { in: productIds } } });
  };

  return { get, add, update, remove, count, removeProducts };
};
