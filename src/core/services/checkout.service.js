import crypto from 'crypto';
import { z } from 'zod';
import { AppError, BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { effectiveUnitPrice, formatRupiah, packageTotals } from '../domain/money.js';
import { chargeableWeightGrams, isPackageFreeShipping, normaliseCourierService } from '../domain/shipping.js';

const createSchema = z.object({
  addressId: z.string().uuid('Choose a delivery address'),
  items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1).max(99) })).min(1, 'Your bag is empty').max(50),
  packages: z
    .array(
      z.object({
        sellerId: z.string().uuid(),
        courierCode: z.string().min(2).max(20),
        courierService: z.string().min(1).max(40),
        shippingFee: z.number().int().min(0),
      })
    )
    .min(1),
  note: z.string().trim().max(200).optional(),
});

const quoteSchema = z.object({
  addressId: z.string().uuid('Choose a delivery address'),
  items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1).max(99) })).min(1, 'Your bag is empty').max(50),
});

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const newOrderCode = () => {
  const bytes = crypto.randomBytes(8);
  return `STB-${[...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('')}`;
};

const parse = (schema, input) => {
  const r = schema.safeParse(input);
  if (!r.success) throw new BadRequestError(r.error.errors.map((e) => e.message).join(', '));
  return r.data;
};

const fullAddress = (a) => [a.street, a.city, a.province, a.postalCode].filter(Boolean).join(', ');

/**
 * Put reserved stock back after an unpaid checkout or a cancelled order.
 * reactivate = true puts sold-out listings back on sale (buyer did not pay);
 * false parks them as INACTIVE so the seller checks the item first.
 */
export const releaseStock = async (tx, items, { reactivate }) => {
  for (const item of items) {
    if (!item.productId) continue;
    const p = await tx.product.update({ where: { id: item.productId }, data: { stock: { increment: item.quantity } } }).catch(() => null);
    if (p && p.status === 'SOLD_OUT' && p.stock > 0) {
      await tx.product.update({ where: { id: p.id }, data: { status: reactivate ? 'ACTIVE' : 'INACTIVE' } });
    }
  }
};

export const makeCheckoutService = ({ prisma, settingsService, shippingService, paymentConfig, notificationService, accountService, logger }) => {
  const assertGateway = () => {
    if (!paymentConfig?.enabled) throw new AppError('Payments are temporarily unavailable. Please try again later.', 503);
  };

  const loadAddress = async (buyerId, addressId) => {
    const address = await prisma.address.findFirst({ where: { id: addressId, userId: buyerId } });
    if (!address) throw new NotFoundError('Delivery address not found');
    if (!address.city) throw new BadRequestError('Your delivery address needs a city.');
    return address;
  };

  /** Load products, price them for this buyer and group them by seller. */
  const buildPackages = async (client, buyerId, items) => {
    const merged = new Map();
    for (const i of items) merged.set(i.productId, (merged.get(i.productId) ?? 0) + i.quantity);
    const ids = [...merged.keys()];
    const products = await client.product.findMany({
      where: { id: { in: ids } },
      include: {
        media: { where: { type: 'IMAGE', status: 'READY' }, orderBy: { sortOrder: 'asc' }, take: 1 },
        seller: {
          select: {
            id: true, username: true, name: true, avatarUrl: true, phone: true, isSuspended: true, sellerActivatedAt: true, shippingCouriers: true,
            addresses: { where: { isDefaultPickup: true }, take: 1 },
          },
        },
      },
    });
    if (products.length !== ids.length) throw new BadRequestError('Some items in your bag are no longer available. Please review your bag.');
    const deals = await client.offer.findMany({ where: { buyerId, status: 'ACCEPTED', productId: { in: ids } }, select: { id: true, productId: true, amount: true } });
    const dealBy = new Map(deals.map((d) => [d.productId, d]));

    const groups = new Map();
    for (const p of products) {
      const quantity = merged.get(p.id);
      if (p.sellerId === buyerId) throw new BadRequestError('You cannot buy your own listing.');
      if (p.status !== 'ACTIVE' || p.seller.isSuspended || !p.seller.sellerActivatedAt) throw new BadRequestError(`"${p.name}" is no longer available.`);
      if (p.stock < quantity) throw new ConflictError(p.stock < 1 ? `"${p.name}" was just sold.` : `Only ${p.stock} of "${p.name}" left.`);
      const pickup = p.seller.addresses[0];
      if (!pickup) throw new BadRequestError(`@${p.seller.username} cannot ship right now. Remove their items to continue.`);
      const deal = dealBy.get(p.id);
      const unitPrice = effectiveUnitPrice(p.price, deal?.amount);
      if (!groups.has(p.sellerId)) groups.set(p.sellerId, { seller: p.seller, pickup, items: [] });
      groups.get(p.sellerId).items.push({
        productId: p.id,
        offerId: deal && unitPrice < p.price ? deal.id : null,
        name: p.name,
        image: p.media[0]?.posterUrl ?? p.media[0]?.url ?? null,
        condition: p.condition,
        hasFlaws: p.hasFlaws,
        flawNotes: p.flawNotes,
        listPrice: p.price,
        unitPrice,
        quantity,
        weightGrams: p.weightGrams,
        lengthCm: p.lengthCm,
        widthCm: p.widthCm,
        heightCm: p.heightCm,
        freeShipping: p.freeShipping,
      });
    }
    return [...groups.values()];
  };

  const courierOptions = async (pkg, address) => {
    const settings = await settingsService.get();
    const couriers = pkg.seller.shippingCouriers.filter((c) => settings.enabledCouriers.includes(c));
    if (!couriers.length) return { couriers, options: [], error: `@${pkg.seller.username} has no courier available.` };
    const weightGrams = chargeableWeightGrams(pkg.items);
    try {
      const options = await shippingService.quote({ originCity: pkg.pickup.city, destinationCity: address.city, weightGrams, couriers });
      return { couriers, weightGrams, options, error: options.length ? null : 'No courier delivers this route.' };
    } catch (err) {
      logger?.warn({ err: { message: err.message } }, 'Shipping quote failed');
      return { couriers, weightGrams, options: [], error: 'Shipping prices are unavailable right now. Please try again shortly.' };
    }
  };

  /** Preview: packages, courier options and totals. Nothing is reserved. */
  const quote = async (buyerId, input) => {
    const data = parse(quoteSchema, input);
    const address = await loadAddress(buyerId, data.addressId);
    const settings = await settingsService.get();
    const packages = await buildPackages(prisma, buyerId, data.items);
    const out = [];
    for (const pkg of packages) {
      const shipping = await courierOptions(pkg, address);
      const freeShipping = isPackageFreeShipping(pkg.items);
      const itemsSubtotal = pkg.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
      out.push({
        seller: { id: pkg.seller.id, username: pkg.seller.username, name: pkg.seller.name, avatarUrl: pkg.seller.avatarUrl },
        shipFromCity: pkg.pickup.city,
        items: pkg.items.map(({ lengthCm, widthCm, heightCm, ...i }) => i),
        itemsSubtotal,
        freeShipping,
        chargeableWeightGrams: shipping.weightGrams ?? chargeableWeightGrams(pkg.items),
        courierOptions: shipping.options.map((o) => ({ ...o, fee: freeShipping ? 0 : o.cost })),
        shippingError: shipping.error,
      });
    }
    return { address, packages: out, itemsTotal: out.reduce((s, p) => s + p.itemsSubtotal, 0), commissionPercent: settings.commissionPercent, paymentExpiryMinutes: paymentConfig.expiryMinutes };
  };

  const create = async (buyerId, input) => {
    assertGateway();
    const buyer = await accountService.getUser(buyerId);
    accountService.assertActive(buyer);
    const data = parse(createSchema, input);
    const address = await loadAddress(buyerId, data.addressId);
    const settings = await settingsService.get();

    // Quote outside the transaction (network), then re-check stock inside it.
    const preview = await buildPackages(prisma, buyerId, data.items);
    const chosen = new Map(data.packages.map((p) => [p.sellerId, p]));
    const priced = [];
    for (const pkg of preview) {
      const choice = chosen.get(pkg.seller.id);
      if (!choice) throw new BadRequestError(`Choose a courier for @${pkg.seller.username}'s items.`);
      const shipping = await courierOptions(pkg, address);
      if (shipping.error && !shipping.options.length) throw new AppError(shipping.error, shipping.couriers.length ? 502 : 400);
      const option = shipping.options.find((o) => o.code === choice.courierCode.toLowerCase() && normaliseCourierService(o.service) === normaliseCourierService(choice.courierService));
      if (!option) throw new BadRequestError(`That courier service is not available for @${pkg.seller.username}'s items. Choose another.`);
      const freeShipping = isPackageFreeShipping(pkg.items);
      const totals = packageTotals({ items: pkg.items, shippingCost: option.cost, freeShipping, commissionPercent: settings.commissionPercent });
      if (totals.shippingFee !== choice.shippingFee) {
        throw new ConflictError('Shipping prices changed. Please review your order and try again.');
      }
      priced.push({ pkg, option, freeShipping, totals, weightGrams: shipping.weightGrams });
    }

    const expiresAt = new Date(Date.now() + paymentConfig.expiryMinutes * 60_000);
    const checkout = await prisma.$transaction(async (tx) => {
      // Lock every product row in a stable order, then re-check stock.
      const productIds = priced.flatMap((p) => p.pkg.items.map((i) => i.productId)).sort();
      for (const id of productIds) await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${id} FOR UPDATE`;
      const fresh = await buildPackages(tx, buyerId, data.items);
      const freshPrice = new Map(fresh.flatMap((g) => g.items.map((i) => [i.productId, i.unitPrice])));
      for (const { pkg } of priced) {
        for (const item of pkg.items) {
          if (freshPrice.get(item.productId) !== item.unitPrice) throw new ConflictError('A price changed while you were checking out. Please review your order.');
        }
      }

      const itemsTotal = priced.reduce((s, p) => s + p.totals.itemsSubtotal, 0);
      const shippingTotal = priced.reduce((s, p) => s + p.totals.shippingFee, 0);
      const created = await tx.checkout.create({
        data: { buyerId, itemsTotal, shippingTotal, total: itemsTotal + shippingTotal, expiresAt },
      });

      for (const { pkg, option, freeShipping, totals, weightGrams } of priced) {
        for (const item of pkg.items) {
          const p = await tx.product.update({ where: { id: item.productId }, data: { stock: { decrement: item.quantity } } });
          if (p.stock < 0) throw new ConflictError(`"${item.name}" was just sold.`);
          if (p.stock === 0) await tx.product.update({ where: { id: p.id }, data: { status: 'SOLD_OUT' } });
        }
        await tx.order.create({
          data: {
            code: newOrderCode(),
            checkoutId: created.id,
            buyerId,
            sellerId: pkg.seller.id,
            status: 'PENDING_PAYMENT',
            itemsSubtotal: totals.itemsSubtotal,
            shippingFee: totals.shippingFee,
            shippingCost: totals.shippingCost,
            freeShipping,
            total: totals.total,
            commissionRate: settings.commissionPercent,
            commissionAmount: totals.commissionAmount,
            sellerEarnings: totals.sellerEarnings,
            courierCode: option.code,
            courierName: option.name,
            courierService: option.service,
            courierEtd: option.etd,
            chargeableWeightGrams: weightGrams,
            shipToName: address.recipientName,
            shipToPhone: address.phone,
            shipToAddress: fullAddress(address),
            shipToCity: address.city,
            shipToProvince: address.province,
            shipToPostalCode: address.postalCode,
            shipFromName: pkg.seller.name,
            shipFromPhone: pkg.pickup.phone || pkg.seller.phone || '',
            shipFromAddress: fullAddress(pkg.pickup),
            shipFromCity: pkg.pickup.city,
            shipFromProvince: pkg.pickup.province,
            shipFromPostalCode: pkg.pickup.postalCode,
            buyerNote: data.note || null,
            items: {
              create: pkg.items.map((i) => ({
                productId: i.productId, offerId: i.offerId, productName: i.name, productImage: i.image,
                productCondition: i.condition, hasFlaws: i.hasFlaws, flawNotes: i.flawNotes,
                listPrice: i.listPrice, unitPrice: i.unitPrice, quantity: i.quantity, weightGrams: i.weightGrams,
              })),
            },
            statusHistory: { create: { status: 'PENDING_PAYMENT', actor: 'BUYER', notes: 'Order placed' } },
          },
        });
      }
      return created;
    });

    return get(buyerId, checkout.id);
  };

  const get = async (buyerId, checkoutId) => {
    const c = await prisma.checkout.findUnique({
      where: { id: checkoutId },
      include: {
        orders: {
          include: { items: true, seller: { select: { id: true, username: true, name: true, avatarUrl: true } } },
          orderBy: { createdAt: 'asc' },
        },
        paymentTransactions: { where: { status: 'PENDING' }, select: { id: true }, take: 1 },
      },
    });
    if (!c) throw new NotFoundError('Checkout not found');
    if (c.buyerId !== buyerId) throw new ForbiddenError('Access denied');
    return {
      id: c.id,
      status: c.status,
      itemsTotal: c.itemsTotal,
      shippingTotal: c.shippingTotal,
      total: c.total,
      expiresAt: c.expiresAt,
      paidAt: c.paidAt,
      createdAt: c.createdAt,
      hasOpenPayment: c.paymentTransactions.length > 0,
      orders: c.orders.map((o) => ({
        id: o.id, code: o.code, status: o.status, seller: o.seller, itemsSubtotal: o.itemsSubtotal, shippingFee: o.shippingFee,
        freeShipping: o.freeShipping, total: o.total, courierName: o.courierName, courierService: o.courierService, courierEtd: o.courierEtd,
        items: o.items.map((i) => ({ id: i.id, productId: i.productId, name: i.productName, image: i.productImage, unitPrice: i.unitPrice, listPrice: i.listPrice, quantity: i.quantity })),
      })),
    };
  };

  const listPending = (buyerId) =>
    prisma.checkout.findMany({ where: { buyerId, status: 'PENDING_PAYMENT', expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, select: { id: true, total: true, expiresAt: true, createdAt: true } });

  /**
   * End an unpaid checkout: orders are cancelled and stock goes back on sale.
   * The payment gateway must be checked first (closeOpenAttempts) — a payment
   * that settled in the meantime wins over the cancellation.
   */
  const closeUnpaid = async (checkoutId, { reason, actor, note }) =>
    prisma.$transaction(async (tx) => {
      const { count } = await tx.checkout.updateMany({
        where: { id: checkoutId, status: 'PENDING_PAYMENT' },
        data: { status: reason === 'UNPAID' ? 'EXPIRED' : 'CANCELLED' },
      });
      if (!count) return false;
      const orders = await tx.order.findMany({ where: { checkoutId, status: 'PENDING_PAYMENT' }, include: { items: true } });
      for (const o of orders) {
        await tx.order.update({ where: { id: o.id }, data: { status: 'CANCELLED', cancelReason: reason, cancelledAt: new Date() } });
        await tx.orderStatusHistory.create({ data: { orderId: o.id, status: 'CANCELLED', actor, notes: note } });
        await releaseStock(tx, o.items, { reactivate: true });
      }
      return true;
    });

  return { quote, create, get, listPending, closeUnpaid, buildPackages };
};

export { formatRupiah };
