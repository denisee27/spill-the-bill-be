import axios from 'axios';
import { BadRequestError, NotFoundError } from '../errors/http-errors.js';
import { ESCROW_STATUSES } from '../domain/order-state.js';

const DAY = 86400_000;

const range = ({ from, to } = {}) => {
  const end = to ? new Date(to) : new Date();
  const start = from ? new Date(from) : new Date(end.getTime() - 29 * DAY);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) throw new BadRequestError('Invalid date range');
  return { start, end };
};

/** Superadmin: monitoring, moderation and the few operations a marketplace owner must do by hand. */
export const makeAdminService = ({ prisma, offerService, notificationService, config: appConfig, logger }) => {
  // ── Metrics ───────────────────────────────────────────────────────────────

  const metrics = async (query = {}) => {
    const { start, end } = range(query);
    const paidInRange = { paidAt: { gte: start, lte: end } };
    const [
      paid, completed, refunds, ordersByStatus, newUsers, newSellers, newListings, activeListings,
      escalatedCases, openCases, pendingWithdrawals, openReports, escrow, walletTotals, series, signups, topSellersRaw, topListings,
    ] = await Promise.all([
      prisma.order.aggregate({ where: paidInRange, _sum: { total: true }, _count: true }),
      prisma.order.aggregate({ where: { status: 'COMPLETED', completedAt: { gte: start, lte: end } }, _sum: { total: true, commissionAmount: true }, _count: true }),
      prisma.order.aggregate({ where: { refundedAt: { gte: start, lte: end } }, _sum: { refundedAmount: true }, _count: true }),
      prisma.order.groupBy({ by: ['status'], _count: true }),
      prisma.user.count({ where: { createdAt: { gte: start, lte: end } } }),
      prisma.user.count({ where: { sellerActivatedAt: { gte: start, lte: end } } }),
      prisma.product.count({ where: { createdAt: { gte: start, lte: end } } }),
      prisma.product.count({ where: { status: 'ACTIVE' } }),
      prisma.case.count({ where: { status: 'ESCALATED' } }),
      prisma.case.count({ where: { status: { in: ['OPEN', 'AWAITING_RETURN', 'RETURN_SHIPPED'] } } }),
      prisma.withdrawal.aggregate({ where: { status: 'PENDING' }, _sum: { netAmount: true }, _count: true }),
      prisma.listingReport.count({ where: { status: 'OPEN' } }),
      prisma.order.aggregate({ where: { status: { in: ESCROW_STATUSES } }, _sum: { total: true }, _count: true }),
      prisma.walletTransaction.groupBy({ by: ['bucket'], _sum: { amount: true } }),
      prisma.$queryRaw`
        SELECT to_char(date_trunc('day', "paidAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Jakarta'), 'YYYY-MM-DD') AS day,
               COUNT(*)::int AS orders, COALESCE(SUM(total), 0)::bigint AS volume
        FROM "Order" WHERE "paidAt" BETWEEN ${start} AND ${end}
        GROUP BY 1 ORDER BY 1`,
      prisma.$queryRaw`
        SELECT to_char(date_trunc('day', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Jakarta'), 'YYYY-MM-DD') AS day, COUNT(*)::int AS users
        FROM "User" WHERE "createdAt" BETWEEN ${start} AND ${end}
        GROUP BY 1 ORDER BY 1`,
      prisma.order.groupBy({ by: ['sellerId'], where: { status: 'COMPLETED', completedAt: { gte: start, lte: end } }, _sum: { total: true }, _count: true, orderBy: { _sum: { total: 'desc' } }, take: 5 }),
      prisma.product.findMany({ where: { status: 'ACTIVE' }, orderBy: { viewCount: 'desc' }, take: 5, select: { id: true, slug: true, name: true, price: true, viewCount: true, _count: { select: { favorites: true } }, seller: { select: { username: true } } } }),
    ]);
    const sellers = await prisma.user.findMany({ where: { id: { in: topSellersRaw.map((s) => s.sellerId) } }, select: { id: true, username: true, name: true } });

    // Fill every day in the range so charts have no gaps.
    const days = [];
    const seriesBy = new Map(series.map((r) => [r.day, r]));
    const signupBy = new Map(signups.map((r) => [r.day, r.users]));
    for (let t = start.getTime(); t <= end.getTime() + 1; t += DAY) {
      const key = new Date(t + 7 * 3600_000).toISOString().slice(0, 10);
      if (days.length && days[days.length - 1].day === key) continue;
      const row = seriesBy.get(key);
      days.push({ day: key, orders: row?.orders ?? 0, volume: Number(row?.volume ?? 0), signups: signupBy.get(key) ?? 0 });
    }

    const wallet = Object.fromEntries(walletTotals.map((w) => [w.bucket, w._sum.amount ?? 0]));
    return {
      range: { from: start, to: end },
      money: {
        paidVolume: paid._sum.total ?? 0,
        paidOrders: paid._count,
        completedVolume: completed._sum.total ?? 0,
        completedOrders: completed._count,
        commissionEarned: completed._sum.commissionAmount ?? 0,
        refunded: refunds._sum.refundedAmount ?? 0,
        refundedOrders: refunds._count,
        // What the platform holds for others right now.
        escrow: escrow._sum.total ?? 0,
        escrowOrders: escrow._count,
        sellerBalances: wallet.EARNINGS ?? 0,
        buyerRefundBalances: wallet.REFUND ?? 0,
      },
      people: { newUsers, newSellers, newListings, activeListings },
      queues: { escalatedCases, openCases, pendingWithdrawals: pendingWithdrawals._count, pendingWithdrawalAmount: pendingWithdrawals._sum.netAmount ?? 0, openReports },
      ordersByStatus: Object.fromEntries(ordersByStatus.map((o) => [o.status, o._count])),
      series: days,
      topSellers: topSellersRaw.map((s) => ({ ...sellers.find((u) => u.id === s.sellerId), volume: s._sum.total ?? 0, orders: s._count })),
      topListings: topListings.map((p) => ({ id: p.id, slug: p.slug, name: p.name, price: p.price, views: p.viewCount, favorites: p._count.favorites, seller: p.seller.username })),
    };
  };

  // ── Umami (self-hosted analytics) ─────────────────────────────────────────

  let umamiToken = null;
  const umamiEnabled = () => !!(appConfig.UMAMI_URL && appConfig.UMAMI_WEBSITE_ID && (appConfig.UMAMI_API_KEY || (appConfig.UMAMI_USERNAME && appConfig.UMAMI_PASSWORD)));

  const umamiHeaders = async () => {
    if (appConfig.UMAMI_API_KEY) return { 'x-umami-api-key': appConfig.UMAMI_API_KEY };
    if (!umamiToken) {
      const { data } = await axios.post(`${appConfig.UMAMI_URL}/api/auth/login`, { username: appConfig.UMAMI_USERNAME, password: appConfig.UMAMI_PASSWORD }, { timeout: 8000 });
      umamiToken = data.token;
    }
    return { Authorization: `Bearer ${umamiToken}` };
  };

  const traffic = async (query = {}) => {
    const shareUrl = appConfig.UMAMI_SHARE_URL || null;
    if (!umamiEnabled()) return shareUrl ? { enabled: true, mode: 'embed', shareUrl } : { enabled: false };
    const { start, end } = range(query);
    const base = `${appConfig.UMAMI_URL}/api/websites/${appConfig.UMAMI_WEBSITE_ID}`;
    const params = { startAt: start.getTime(), endAt: end.getTime() };
    const get = async (url, extra = {}) => {
      try {
        return (await axios.get(url, { params: { ...params, ...extra }, headers: await umamiHeaders(), timeout: 8000 })).data;
      } catch (err) {
        if (err.response?.status === 401) umamiToken = null;
        throw err;
      }
    };
    try {
      const [stats, pageviews, pages, referrers] = await Promise.all([
        get(`${base}/stats`),
        get(`${base}/pageviews`, { unit: 'day', timezone: 'Asia/Jakarta' }),
        get(`${base}/metrics`, { type: 'url', limit: 10 }),
        get(`${base}/metrics`, { type: 'referrer', limit: 10 }),
      ]);
      const val = (v) => (typeof v === 'object' && v !== null ? v.value : v) ?? 0;
      return {
        enabled: true,
        mode: 'api',
        shareUrl,
        visitors: val(stats.visitors),
        pageviews: val(stats.pageviews),
        visits: val(stats.visits),
        bounces: val(stats.bounces),
        series: (pageviews.pageviews ?? []).map((p, i) => ({ day: String(p.x).slice(0, 10), pageviews: p.y, visitors: pageviews.sessions?.[i]?.y ?? 0 })),
        topPages: pages.map((p) => ({ path: p.x, views: p.y })),
        topReferrers: referrers.map((p) => ({ source: p.x || '(direct)', views: p.y })),
      };
    } catch (err) {
      logger.warn({ err: { message: err.message } }, 'Umami request failed');
      return shareUrl ? { enabled: true, mode: 'embed', shareUrl } : { enabled: true, error: 'Traffic data is unavailable right now.' };
    }
  };

  // ── Users ─────────────────────────────────────────────────────────────────

  const listUsers = async ({ q, filter, page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const and = [];
    if (q) {
      const term = String(q).trim();
      and.push({ OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { username: { contains: term.toLowerCase() } }] });
    }
    if (filter === 'sellers') and.push({ sellerActivatedAt: { not: null } });
    if (filter === 'suspended') and.push({ isSuspended: true });
    if (filter === 'admins') and.push({ role: 'ADMIN' });
    const where = and.length ? { AND: and } : {};
    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (Math.max(1, Number(page) || 1) - 1) * take,
        take,
        select: { id: true, name: true, email: true, username: true, avatarUrl: true, role: true, isSuspended: true, sellerActivatedAt: true, createdAt: true, _count: { select: { products: true, purchases: true, sales: true } } },
      }),
      prisma.user.count({ where }),
    ]);
    return { items, total };
  };

  const userDetail = async (id) => {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true, name: true, email: true, username: true, avatarUrl: true, phone: true, role: true, isSuspended: true, suspendedReason: true, sellerActivatedAt: true, createdAt: true,
        payoutAccount: { select: { bankName: true, accountNumber: true, accountHolder: true, updatedAt: true, holdUntil: true } },
        addresses: { select: { id: true, label: true, city: true, province: true, isDefault: true, isDefaultPickup: true } },
        _count: { select: { products: true, purchases: true, sales: true } },
      },
    });
    if (!user) throw new NotFoundError('User not found');
    const [balances, sellerRating, cancellations, recentOrders] = await Promise.all([
      prisma.walletTransaction.groupBy({ by: ['bucket'], where: { userId: id }, _sum: { amount: true } }),
      prisma.sellerReview.aggregate({ where: { sellerId: id }, _avg: { rating: true }, _count: true }),
      prisma.order.count({ where: { sellerId: id, status: 'CANCELLED', cancelReason: { in: ['SELLER_CANCELLED', 'SHIP_DEADLINE'] } } }),
      prisma.order.findMany({ where: { OR: [{ buyerId: id }, { sellerId: id }] }, orderBy: { createdAt: 'desc' }, take: 15, select: { id: true, code: true, status: true, total: true, createdAt: true, buyerId: true } }),
    ]);
    return {
      ...user,
      balances: Object.fromEntries(balances.map((b) => [b.bucket, b._sum.amount ?? 0])),
      sellerRating: sellerRating._count ? Math.round(sellerRating._avg.rating * 10) / 10 : null,
      sellerRatingCount: sellerRating._count,
      sellerCancellations: cancellations,
      recentOrders: recentOrders.map(({ buyerId, ...o }) => ({ ...o, role: buyerId === id ? 'BUYER' : 'SELLER' })),
    };
  };

  const setSuspended = async (adminId, id, { suspended, reason }) => {
    if (id === adminId) throw new BadRequestError('You cannot suspend yourself.');
    const user = await prisma.user.findUnique({ where: { id }, select: { role: true } });
    if (!user) throw new NotFoundError('User not found');
    if (user.role === 'ADMIN') throw new BadRequestError('Superadmins cannot be suspended.');
    if (suspended && (!reason || reason.trim().length < 5)) throw new BadRequestError('Give a reason (at least 5 characters).');
    await prisma.user.update({ where: { id }, data: { isSuspended: !!suspended, suspendedReason: suspended ? reason.trim() : null } });
    if (suspended) {
      const listings = await prisma.product.findMany({ where: { sellerId: id, status: 'ACTIVE' }, select: { id: true } });
      for (const p of listings) await offerService.closeOffersForProduct(p.id, 'The seller is not available right now.');
    }
    notificationService.notify(id, {
      type: suspended ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_RESTORED',
      title: suspended ? 'Your account was suspended' : 'Your account was restored',
      message: suspended ? `Reason: ${reason.trim()}. Open orders continue; contact support if you think this is a mistake.` : 'You can buy and sell again.',
      email: suspended
        ? { subject: 'Your account was suspended', headline: 'Your Spill the Bill account was suspended', paragraphs: [`Reason: ${reason.trim()}`, 'Your listings are hidden and you cannot buy, sell or negotiate. Orders already paid continue so buyers and sellers are protected. Reply to this e-mail if you think this is a mistake.'] }
        : { subject: 'Your account was restored', headline: 'Welcome back!', paragraphs: ['Your account is active again. Your listings are visible and you can buy and sell.'] },
    });
    return userDetail(id);
  };

  // ── Listings & reports ────────────────────────────────────────────────────

  const listListings = async ({ q, status, reported, page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const and = [];
    if (status) and.push({ status });
    if (reported === 'true') and.push({ reports: { some: { status: 'OPEN' } } });
    if (q) and.push({ OR: [{ name: { contains: String(q), mode: 'insensitive' } }, { seller: { username: { contains: String(q).toLowerCase() } } }] });
    const where = and.length ? { AND: and } : {};
    const [rows, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: reported === 'true' ? { updatedAt: 'desc' } : { createdAt: 'desc' },
        skip: (Math.max(1, Number(page) || 1) - 1) * take,
        take,
        select: {
          id: true, slug: true, name: true, price: true, status: true, removedReason: true, createdAt: true, viewCount: true,
          seller: { select: { id: true, username: true, isSuspended: true } },
          media: { where: { type: 'IMAGE' }, orderBy: { sortOrder: 'asc' }, take: 1, select: { posterUrl: true, url: true } },
          reports: { where: { status: 'OPEN' }, select: { id: true, reason: true, details: true, createdAt: true, reporter: { select: { username: true } } } },
        },
      }),
      prisma.product.count({ where }),
    ]);
    return { items: rows.map((p) => ({ ...p, image: p.media[0]?.posterUrl ?? p.media[0]?.url ?? null, media: undefined })), total };
  };

  const takeDown = async (id, { reason }) => {
    if (!reason || reason.trim().length < 5) throw new BadRequestError('Give a reason the seller will see (at least 5 characters).');
    const p = await prisma.product.findUnique({ where: { id }, select: { id: true, name: true, sellerId: true } });
    if (!p) throw new NotFoundError('Listing not found');
    await prisma.$transaction([
      prisma.product.update({ where: { id }, data: { status: 'REMOVED', removedReason: reason.trim() } }),
      prisma.listingReport.updateMany({ where: { productId: id, status: 'OPEN' }, data: { status: 'ACTIONED' } }),
    ]);
    await offerService.closeOffersForProduct(id, 'This listing was removed.');
    notificationService.notify(p.sellerId, {
      type: 'LISTING_REMOVED',
      title: 'A listing was taken down',
      message: `"${p.name}" was removed: ${reason.trim()}`,
      link: '/sell',
      email: { subject: 'Your listing was taken down', headline: `"${p.name}" was removed`, paragraphs: [`Reason: ${reason.trim()}`, 'Please make sure your listings follow the Spill the Bill rules. Reply to this e-mail if you think this was a mistake.'] },
    });
    return { id, status: 'REMOVED' };
  };

  const restore = async (id) => {
    const p = await prisma.product.findUnique({ where: { id }, select: { status: true, sellerId: true, name: true } });
    if (!p) throw new NotFoundError('Listing not found');
    if (p.status !== 'REMOVED') throw new BadRequestError('Only removed listings can be restored.');
    await prisma.product.update({ where: { id }, data: { status: 'INACTIVE', removedReason: null } });
    notificationService.notify(p.sellerId, { type: 'LISTING_RESTORED', title: 'Listing restored', message: `"${p.name}" was restored. Reactivate it to put it back on sale.`, link: '/sell' });
    return { id, status: 'INACTIVE' };
  };

  const dismissReports = async (productId) => {
    const { count } = await prisma.listingReport.updateMany({ where: { productId, status: 'OPEN' }, data: { status: 'DISMISSED' } });
    return { dismissed: count };
  };

  // ── Transactions ──────────────────────────────────────────────────────────

  const transactions = async ({ status, q, page = 1, limit = 30 } = {}) => {
    const take = Math.min(100, Number(limit) || 30);
    const and = [];
    if (status) and.push({ status });
    if (q) and.push({ OR: [{ providerOrderId: { contains: String(q) } }, { checkout: { buyer: { username: { contains: String(q).toLowerCase() } } } }] });
    const where = and.length ? { AND: and } : {};
    const [rows, total] = await Promise.all([
      prisma.paymentTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (Math.max(1, Number(page) || 1) - 1) * take,
        take,
        select: {
          id: true, providerOrderId: true, amount: true, status: true, providerStatus: true, paymentType: true, paidAt: true, createdAt: true,
          checkout: { select: { id: true, status: true, buyer: { select: { username: true } }, orders: { select: { id: true, code: true, status: true } } } },
        },
      }),
      prisma.paymentTransaction.count({ where }),
    ]);
    return { items: rows, total };
  };

  return { metrics, traffic, listUsers, userDetail, setSuspended, listListings, takeDown, restore, dismissReports, transactions };
};
