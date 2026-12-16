import { z } from 'zod';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { findContactInfo } from '../domain/contact-filter.js';
import { PACKAGE_PRESETS } from '../domain/shipping.js';
import { ACTIVE_OFFER_STATUSES } from '../domain/offer-rules.js';
import { ESCROW_STATUSES } from '../domain/order-state.js';

export const CONDITIONS = ['NEW', 'LIKE_NEW', 'GOOD', 'FAIR'];
export const CONDITION_LABEL = { NEW: 'Brand new', LIKE_NEW: 'Like new', GOOD: 'Good', FAIR: 'Fair' };
const OPEN_ORDER_STATUSES = ['PENDING_PAYMENT', ...ESCROW_STATUSES];

const intFromInput = (min, max, msg) =>
  z.preprocess((v) => (v === '' || v == null ? undefined : Number(v)), z.number({ invalid_type_error: msg }).int(msg).min(min, msg).max(max, msg));

const baseSchema = z.object({
  name: z.string().trim().min(5, 'Title must be at least 5 characters').max(80, 'Title can be up to 80 characters'),
  description: z.string().trim().min(20, 'Description must be at least 20 characters').max(3000),
  categoryId: z.string().uuid('Choose a category'),
  condition: z.enum(CONDITIONS, { errorMap: () => ({ message: 'Choose the condition' }) }),
  brand: z.string().trim().max(40).optional().nullable().transform((v) => v || null),
  size: z.string().trim().max(20).optional().nullable().transform((v) => v || null),
  price: intFromInput(1000, 1_000_000_000, 'Price must be a whole number of at least Rp1.000'),
  stock: intFromInput(1, 99, 'Stock must be between 1 and 99').default(1),
  // Preloved items can't be returned, so every flaw must be disclosed up front.
  hasFlaws: z.boolean({ required_error: 'Tell buyers whether the item has any flaws', invalid_type_error: 'Tell buyers whether the item has any flaws' }),
  flawNotes: z.string().trim().max(1000, 'Flaw notes can be up to 1000 characters').optional().nullable().transform((v) => v || null),
  negotiable: z.boolean().default(false),
  freeShipping: z.boolean().default(false),
  weightGrams: intFromInput(1, 50_000, 'Weight must be between 1 g and 50 kg'),
  packageSize: z.enum(['SMALL', 'MEDIUM', 'LARGE', 'CUSTOM']).default('SMALL'),
  lengthCm: intFromInput(1, 200, 'Length must be 1–200 cm').optional(),
  widthCm: intFromInput(1, 200, 'Width must be 1–200 cm').optional(),
  heightCm: intFromInput(1, 200, 'Height must be 1–200 cm').optional(),
  mediaIds: z.array(z.string().uuid()).min(1, 'Add at least one photo').max(9),
});

const parse = (schema, input) => {
  const r = schema.safeParse(input);
  if (!r.success) throw new BadRequestError(r.error.errors.map((e) => e.message).join(', '));
  return r.data;
};

const dimensionsFrom = (data, current) => {
  if (data.packageSize && data.packageSize !== 'CUSTOM') return PACKAGE_PRESETS[data.packageSize];
  const dims = {
    lengthCm: data.lengthCm ?? current?.lengthCm,
    widthCm: data.widthCm ?? current?.widthCm,
    heightCm: data.heightCm ?? current?.heightCm,
  };
  if (!dims.lengthCm || !dims.widthCm || !dims.heightCm) throw new BadRequestError('Enter the package length, width and height.');
  return dims;
};

export const packageSizeOf = (p) => {
  for (const [key, d] of Object.entries(PACKAGE_PRESETS)) {
    if (d.lengthCm === p.lengthCm && d.widthCm === p.widthCm && d.heightCm === p.heightCm) return key;
  }
  return 'CUSTOM';
};

const MIN_FLAW_NOTES = 10;
/** Flaws must be described (what and where) when the seller says there are some. */
const assertFlaws = (hasFlaws, flawNotes) => {
  if (hasFlaws === true && (!flawNotes || flawNotes.length < MIN_FLAW_NOTES)) {
    throw new BadRequestError('Describe each flaw and where it is (at least 10 characters), e.g. "small stain on the left sleeve".');
  }
};

const assertNoContactInfo = (fields) => {
  for (const [label, value] of Object.entries(fields)) {
    const kind = findContactInfo(value);
    if (kind) throw new BadRequestError(`Please remove the ${kind} from the ${label}. Buyers and sellers talk through price negotiation only.`);
  }
};

const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 60);
const shortId = () => Math.random().toString(36).slice(2, 8);

const CARD_INCLUDE = {
  media: { where: { status: 'READY' }, orderBy: { sortOrder: 'asc' }, take: 3, select: { type: true, url: true, posterUrl: true } },
  seller: { select: { id: true, username: true, name: true, avatarUrl: true } },
  _count: { select: { favorites: true } },
};

export const makeListingService = ({ prisma, categoryService, mediaService, accountService, offerService }) => {
  const sellerRatings = async (sellerIds) => {
    if (!sellerIds.length) return new Map();
    const rows = await prisma.sellerReview.groupBy({ by: ['sellerId'], where: { sellerId: { in: sellerIds } }, _avg: { rating: true }, _count: true });
    return new Map(rows.map((r) => [r.sellerId, { rating: Math.round(r._avg.rating * 10) / 10, ratingCount: r._count }]));
  };

  const toCard = (p, ratings) => {
    const images = p.media.filter((m) => m.type === 'IMAGE');
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      price: p.price,
      brand: p.brand,
      size: p.size,
      condition: p.condition,
      status: p.status,
      negotiable: p.negotiable,
      freeShipping: p.freeShipping,
      stock: p.stock,
      image: images[0]?.posterUrl ?? images[0]?.url ?? null,
      imageFull: images[0]?.url ?? null,
      hoverImage: images[1]?.posterUrl ?? images[1]?.url ?? null,
      hasVideo: p.media.some((m) => m.type === 'VIDEO'),
      favoriteCount: p._count?.favorites ?? 0,
      createdAt: p.createdAt,
      seller: { ...p.seller, ...(ratings?.get(p.sellerId) ?? { rating: null, ratingCount: 0 }) },
    };
  };

  const toCards = async (products) => {
    const ratings = await sellerRatings([...new Set(products.map((p) => p.sellerId))]);
    return products.map((p) => toCard(p, ratings));
  };

  // ── Public browse ─────────────────────────────────────────────────────────

  const browse = async (query = {}) => {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(60, Math.max(1, Number(query.limit) || 24));
    const and = [{ seller: { isSuspended: false } }];
    const statuses = query.status === 'SOLD' ? ['SOLD_OUT'] : ['ACTIVE'];
    and.push({ status: { in: statuses } });

    if (query.category) {
      const ids = await categoryService.idsForFilter(query.category);
      and.push({ categoryId: { in: ids.length ? ids : ['00000000-0000-0000-0000-000000000000'] } });
    }
    if (query.seller) and.push({ seller: { username: String(query.seller).toLowerCase() } });
    if (query.sellerId) and.push({ sellerId: query.sellerId });
    if (query.excludeId) and.push({ id: { not: query.excludeId } });
    if (query.q) {
      const q = String(query.q).trim().slice(0, 80);
      and.push({ OR: [{ name: { contains: q, mode: 'insensitive' } }, { brand: { contains: q, mode: 'insensitive' } }, { description: { contains: q, mode: 'insensitive' } }] });
    }
    if (query.condition) {
      const list = String(query.condition).split(',').filter((c) => CONDITIONS.includes(c));
      if (list.length) and.push({ condition: { in: list } });
    }
    if (query.size) and.push({ size: { equals: String(query.size), mode: 'insensitive' } });
    if (query.minPrice) and.push({ price: { gte: Number(query.minPrice) || 0 } });
    if (query.maxPrice) and.push({ price: { lte: Number(query.maxPrice) || 0 } });
    if (query.freeShipping === 'true' || query.freeShipping === true) and.push({ freeShipping: true });
    if (query.negotiable === 'true' || query.negotiable === true) and.push({ negotiable: true });

    const orderBy = {
      newest: [{ createdAt: 'desc' }],
      price_asc: [{ price: 'asc' }, { createdAt: 'desc' }],
      price_desc: [{ price: 'desc' }, { createdAt: 'desc' }],
      popular: [{ viewCount: 'desc' }, { createdAt: 'desc' }],
    }[query.sort] ?? [{ createdAt: 'desc' }];

    const where = { AND: and };
    const [products, total] = await Promise.all([
      prisma.product.findMany({ where, orderBy, skip: (page - 1) * limit, take: limit, include: CARD_INCLUDE }),
      prisma.product.count({ where }),
    ]);
    return { items: await toCards(products), total, page, limit, totalPages: Math.ceil(total / limit) };
  };

  const suggestions = async (q) => {
    const term = String(q ?? '').trim();
    if (term.length < 2) return [];
    const rows = await prisma.product.findMany({
      where: { status: 'ACTIVE', seller: { isSuspended: false }, OR: [{ name: { contains: term, mode: 'insensitive' } }, { brand: { contains: term, mode: 'insensitive' } }] },
      select: { id: true, slug: true, name: true, price: true, media: { where: { type: 'IMAGE', status: 'READY' }, orderBy: { sortOrder: 'asc' }, take: 1, select: { posterUrl: true, url: true } } },
      orderBy: { viewCount: 'desc' },
      take: 6,
    });
    return rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, price: r.price, image: r.media[0]?.posterUrl ?? r.media[0]?.url ?? null }));
  };

  const findByIdOrSlug = (idOrSlug) =>
    prisma.product.findFirst({
      where: /^[0-9a-f-]{36}$/i.test(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug },
      include: {
        media: { orderBy: { sortOrder: 'asc' } },
        category: { include: { parent: true } },
        seller: { select: { id: true, username: true, name: true, avatarUrl: true, isSuspended: true, createdAt: true } },
        _count: { select: { favorites: true } },
      },
    });

  /** Product page. `viewerId` adds the viewer's own context (offer, favourite, owner). */
  const detail = async (idOrSlug, viewerId = null) => {
    const p = await findByIdOrSlug(idOrSlug);
    const isOwner = !!viewerId && p?.sellerId === viewerId;
    if (!p || (!isOwner && (p.status === 'REMOVED' || p.status === 'INACTIVE' || p.seller.isSuspended))) throw new NotFoundError('This listing is not available');

    const [seller, isFavorited, viewerOffer] = await Promise.all([
      accountService.publicProfile(p.seller.username).catch(() => null),
      viewerId ? prisma.favorite.findUnique({ where: { userId_productId: { userId: viewerId, productId: p.id } } }).then(Boolean) : false,
      viewerId && !isOwner ? offerService.viewerContext(viewerId, p) : null,
    ]);

    const media = p.media.filter((m) => isOwner || m.status === 'READY').map(mediaService.toPublic);
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      description: p.description,
      price: p.price,
      brand: p.brand,
      size: p.size,
      condition: p.condition,
      conditionLabel: CONDITION_LABEL[p.condition],
      hasFlaws: p.hasFlaws,
      flawNotes: p.flawNotes,
      status: p.status,
      removedReason: isOwner ? p.removedReason : undefined,
      stock: p.stock,
      negotiable: p.negotiable,
      freeShipping: p.freeShipping,
      weightGrams: p.weightGrams,
      lengthCm: p.lengthCm,
      widthCm: p.widthCm,
      heightCm: p.heightCm,
      packageSize: packageSizeOf(p),
      viewCount: p.viewCount,
      favoriteCount: p._count.favorites,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      category: p.category && { id: p.category.id, name: p.category.name, slug: p.category.slug, parent: p.category.parent && { id: p.category.parent.id, name: p.category.parent.name, slug: p.category.parent.slug } },
      media,
      seller: seller ?? { id: p.seller.id, username: p.seller.username, name: p.seller.name, avatarUrl: p.seller.avatarUrl },
      viewer: { isOwner, isFavorited, ...(viewerOffer ?? {}) },
    };
  };

  const incrementView = (id) => prisma.product.updateMany({ where: { id }, data: { viewCount: { increment: 1 } } });

  // ── Seller CRUD ───────────────────────────────────────────────────────────

  const loadOwned = async (sellerId, id) => {
    const p = await prisma.product.findUnique({ where: { id } });
    if (!p) throw new NotFoundError('Listing not found');
    if (p.sellerId !== sellerId) throw new ForbiddenError('This is not your listing');
    return p;
  };

  const myListings = async (sellerId, { status, page = 1, limit = 24 } = {}) => {
    const take = Math.min(60, Number(limit) || 24);
    const skip = (Math.max(1, Number(page) || 1) - 1) * take;
    const where = { sellerId, ...(status ? { status } : { status: { not: 'REMOVED' } }) };
    const [rows, total, counts] = await Promise.all([
      prisma.product.findMany({ where, orderBy: { updatedAt: 'desc' }, skip, take, include: { ...CARD_INCLUDE, media: { orderBy: { sortOrder: 'asc' }, take: 3, select: { type: true, url: true, posterUrl: true, status: true } }, _count: { select: { favorites: true, offers: { where: { status: 'PENDING_SELLER' } } } } } }),
      prisma.product.count({ where }),
      prisma.product.groupBy({ by: ['status'], where: { sellerId }, _count: true }),
    ]);
    const cards = await toCards(rows);
    return {
      items: cards.map((c, i) => ({ ...c, viewCount: rows[i].viewCount, pendingOffers: rows[i]._count.offers, removedReason: rows[i].removedReason })),
      total,
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
    };
  };

  const create = async (sellerId, input) => {
    await accountService.assertSeller(sellerId);
    const data = parse(baseSchema, input);
    assertFlaws(data.hasFlaws, data.flawNotes);
    assertNoContactInfo({ title: data.name, description: data.description, brand: data.brand, size: data.size, 'flaw notes': data.flawNotes });
    await categoryService.assertLeaf(data.categoryId);
    const dims = dimensionsFrom(data);

    return prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          sellerId,
          name: data.name,
          slug: `${slugify(data.name)}-${shortId()}`,
          description: data.description,
          categoryId: data.categoryId,
          condition: data.condition,
          brand: data.brand,
          size: data.size,
          price: data.price,
          stock: data.stock,
          hasFlaws: data.hasFlaws,
          flawNotes: data.hasFlaws ? data.flawNotes : null,
          negotiable: data.negotiable,
          freeShipping: data.freeShipping,
          weightGrams: data.weightGrams,
          ...dims,
          status: 'ACTIVE',
        },
      });
      await mediaService.attachToProduct(tx, { ownerId: sellerId, productId: product.id, mediaIds: data.mediaIds });
      return { id: product.id, slug: product.slug };
    });
  };

  const update = async (sellerId, id, input) => {
    const current = await loadOwned(sellerId, id);
    if (current.status === 'REMOVED') throw new ForbiddenError('This listing was taken down and cannot be edited.');
    await accountService.assertSeller(sellerId);
    const data = parse(baseSchema.partial(), input);
    if (data.hasFlaws !== undefined || data.flawNotes !== undefined) {
      const hasFlaws = data.hasFlaws ?? current.hasFlaws;
      const flawNotes = data.flawNotes !== undefined ? data.flawNotes : current.flawNotes;
      assertFlaws(hasFlaws, flawNotes);
      data.hasFlaws = hasFlaws;
      data.flawNotes = hasFlaws ? flawNotes : null;
    }
    assertNoContactInfo({ title: data.name, description: data.description, brand: data.brand, size: data.size, 'flaw notes': data.flawNotes });
    if (data.categoryId) await categoryService.assertLeaf(data.categoryId);

    const update = {};
    for (const k of ['name', 'description', 'categoryId', 'condition', 'brand', 'size', 'price', 'hasFlaws', 'flawNotes', 'negotiable', 'freeShipping', 'weightGrams']) {
      if (data[k] !== undefined) update[k] = data[k];
    }
    if (data.packageSize || data.lengthCm || data.widthCm || data.heightCm) Object.assign(update, dimensionsFrom({ packageSize: data.packageSize ?? 'CUSTOM', ...data }, current));
    if (data.stock !== undefined) {
      update.stock = data.stock;
      if (current.status === 'SOLD_OUT' && data.stock > 0) update.status = 'ACTIVE';
    }

    await prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id }, data: update });
      if (data.mediaIds) await mediaService.attachToProduct(tx, { ownerId: sellerId, productId: id, mediaIds: data.mediaIds });
    });
    if (data.negotiable === false) await offerService.closeOffersForProduct(id, 'The seller turned off negotiation for this item.', { pendingOnly: true });
    return { id, slug: current.slug };
  };

  /** ACTIVE ↔ INACTIVE (hide/unhide). */
  const setStatus = async (sellerId, id, status) => {
    const current = await loadOwned(sellerId, id);
    if (!['ACTIVE', 'INACTIVE'].includes(status)) throw new BadRequestError('Status must be ACTIVE or INACTIVE');
    if (current.status === 'REMOVED') throw new ForbiddenError('This listing was taken down by Spill the Bill.');
    if (status === 'ACTIVE') {
      await accountService.assertSeller(sellerId);
      if (current.stock < 1) throw new BadRequestError('Add stock before reactivating this listing.');
    }
    await prisma.product.update({ where: { id }, data: { status } });
    if (status === 'INACTIVE') await offerService.closeOffersForProduct(id, 'The seller is no longer selling this item.');
    return { id, status };
  };

  const remove = async (sellerId, id) => {
    await loadOwned(sellerId, id);
    const open = await prisma.orderItem.count({ where: { productId: id, order: { status: { in: OPEN_ORDER_STATUSES } } } });
    if (open) throw new ConflictError('This item has an order in progress. Finish or cancel the order first.');
    await offerService.closeOffersForProduct(id, 'The seller deleted this listing.');
    await prisma.product.delete({ where: { id } });
    return { deleted: true };
  };

  // ── Reports (anyone signed in) ────────────────────────────────────────────

  const REPORT_REASONS = ['COUNTERFEIT', 'PROHIBITED', 'MISLEADING', 'OFFENSIVE', 'SPAM', 'CONTACT_INFO', 'OTHER'];
  const report = async (reporterId, productId, { reason, details }) => {
    if (!REPORT_REASONS.includes(reason)) throw new BadRequestError('Choose a reason');
    const p = await prisma.product.findUnique({ where: { id: productId }, select: { sellerId: true } });
    if (!p) throw new NotFoundError('Listing not found');
    if (p.sellerId === reporterId) throw new BadRequestError('You cannot report your own listing.');
    await prisma.listingReport.upsert({
      where: { productId_reporterId: { productId, reporterId } },
      update: { reason, details: details?.slice(0, 500) ?? null, status: 'OPEN', createdAt: new Date() },
      create: { productId, reporterId, reason, details: details?.slice(0, 500) ?? null },
    });
    return { reported: true };
  };

  return { browse, suggestions, detail, incrementView, myListings, create, update, setStatus, remove, report, toCards, CARD_INCLUDE, REPORT_REASONS };
};

export { ACTIVE_OFFER_STATUSES };
