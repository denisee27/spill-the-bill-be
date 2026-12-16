import { z } from 'zod';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { USERNAME_RE, USERNAME_CHANGE_COOLDOWN_DAYS, isReservedUsername, usernameCandidates } from '../domain/username.js';
import { addHours } from '../domain/time.js';

export const PAYOUT_HOLD_HOURS = 24;

const phoneSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s.-]/g, ''))
  .refine((v) => /^(\+62|62|0)8\d{7,12}$/.test(v), 'Enter a valid Indonesian mobile number (08…)');

const payoutSchema = z.object({
  bankName: z.string().trim().min(2).max(50),
  accountNumber: z.string().trim().regex(/^\d{6,20}$/, 'Account number must be 6–20 digits'),
  accountHolder: z.string().trim().min(2).max(80),
  confirmed: z.literal(true, { errorMap: () => ({ message: 'Please confirm the account details are correct' }) }),
});

const profileSchema = z
  .object({
    name: z.string().trim().min(2).max(60).optional(),
    username: z.string().trim().toLowerCase().optional(),
    phone: phoneSchema.optional(),
    avatarUrl: z.string().max(500).nullable().optional(),
  })
  .strict();

const parse = (schema, input) => {
  const r = schema.safeParse(input);
  if (!r.success) throw new BadRequestError(r.error.errors.map((e) => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message)).join(', '));
  return r.data;
};

/** Shape of the signed-in user returned by /auth/me, login and register. */
export const toSessionUser = (u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  username: u.username,
  avatarUrl: u.avatarUrl ?? null,
  phone: u.phone,
  role: u.role,
  isSuspended: !!u.isSuspended,
  isSeller: !!u.sellerActivatedAt,
  sellerActivatedAt: u.sellerActivatedAt ?? null,
  usernameChangedAt: u.usernameChangedAt ?? null,
  createdAt: u.createdAt,
  isMember: u.isMember,
  memberSince: u.memberSince,
  memberExpiry: u.memberExpiry,
});

export const makeAccountService = ({ prisma, settingsService }) => {
  const generateUsername = async (nameOrEmail) => {
    for (const candidate of usernameCandidates(nameOrEmail, 8)) {
      const taken = await prisma.user.findUnique({ where: { username: candidate }, select: { id: true } });
      if (!taken) return candidate;
    }
    return `user_${Date.now().toString(36)}`;
  };

  const getUser = async (userId) => {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundError('Account not found');
    return user;
  };

  const assertActive = (user) => {
    if (user.isSuspended) throw new ForbiddenError('Your account is suspended. Contact Spill the Bill support.');
  };

  const updateProfile = async (userId, input) => {
    const data = parse(profileSchema, input);
    const user = await getUser(userId);
    const update = {};
    if (data.name !== undefined) update.name = data.name;
    if (data.phone !== undefined) update.phone = data.phone;
    if (data.avatarUrl !== undefined) update.avatarUrl = data.avatarUrl;
    if (data.username !== undefined && data.username !== user.username) {
      if (!USERNAME_RE.test(data.username)) throw new BadRequestError('Usernames use 3–20 lowercase letters, numbers or underscores.');
      if (isReservedUsername(data.username)) throw new BadRequestError('That username is reserved.');
      if (user.usernameChangedAt) {
        const nextAllowed = new Date(user.usernameChangedAt.getTime() + USERNAME_CHANGE_COOLDOWN_DAYS * 86400_000);
        if (nextAllowed > new Date()) {
          throw new BadRequestError(`You can change your username again on ${nextAllowed.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' })}.`);
        }
      }
      const taken = await prisma.user.findUnique({ where: { username: data.username }, select: { id: true } });
      if (taken) throw new ConflictError('That username is taken.');
      update.username = data.username;
      update.usernameChangedAt = new Date();
    }
    const saved = await prisma.user.update({ where: { id: userId }, data: update });
    return toSessionUser(saved);
  };

  // ── Seller ────────────────────────────────────────────────────────────────

  const sellerStatus = async (userId) => {
    const user = await getUser(userId);
    const [pickup, payout, couriers] = await Promise.all([
      prisma.address.findFirst({ where: { userId, isDefaultPickup: true } }),
      prisma.payoutAccount.findUnique({ where: { userId } }),
      settingsService.couriers(),
    ]);
    const enabled = couriers.map((c) => c.code);
    return {
      isSeller: !!user.sellerActivatedAt,
      sellerActivatedAt: user.sellerActivatedAt,
      checklist: {
        phone: !!user.phone,
        pickupAddress: !!pickup,
        payoutAccount: !!payout,
        couriers: user.shippingCouriers.some((c) => enabled.includes(c)),
      },
      phone: user.phone,
      pickupAddress: pickup,
      payoutAccount: payout ? maskPayout(payout) : null,
      shippingCouriers: user.shippingCouriers.filter((c) => enabled.includes(c)),
      availableCouriers: couriers,
    };
  };

  const maskPayout = (p) => ({
    bankName: p.bankName,
    accountHolder: p.accountHolder,
    accountNumberMasked: `•••• ${p.accountNumber.slice(-4)}`,
    holdUntil: p.holdUntil && p.holdUntil > new Date() ? p.holdUntil : null,
    updatedAt: p.updatedAt,
  });

  const setCouriers = async (userId, codes) => {
    const enabled = (await settingsService.couriers()).map((c) => c.code);
    const list = [...new Set((Array.isArray(codes) ? codes : []).map(String))].filter((c) => enabled.includes(c));
    if (list.length === 0) throw new BadRequestError('Choose at least one courier you can drop parcels at.');
    await prisma.user.update({ where: { id: userId }, data: { shippingCouriers: list } });
    return list;
  };

  const savePayoutAccount = async (userId, input) => {
    const data = parse(payoutSchema, input);
    const existing = await prisma.payoutAccount.findUnique({ where: { userId } });
    const changed = existing && (existing.accountNumber !== data.accountNumber || existing.bankName !== data.bankName || existing.accountHolder !== data.accountHolder);
    const fields = { bankName: data.bankName, accountNumber: data.accountNumber, accountHolder: data.accountHolder, confirmedAt: new Date() };
    const saved = existing
      ? await prisma.payoutAccount.update({
          where: { userId },
          data: { ...fields, ...(changed ? { holdUntil: addHours(new Date(), PAYOUT_HOLD_HOURS) } : {}) },
        })
      : await prisma.payoutAccount.create({ data: { userId, ...fields } });
    return maskPayout(saved);
  };

  /**
   * Turn on selling. Needs a phone, a pickup address, a payout account and at
   * least one courier. Each piece can also be sent here in one go from the
   * onboarding form.
   */
  const activateSeller = async (userId, input = {}) => {
    const user = await getUser(userId);
    assertActive(user);
    if (input.phone) await updateProfile(userId, { phone: input.phone });
    if (input.pickupAddressId) {
      const address = await prisma.address.findFirst({ where: { id: input.pickupAddressId, userId } });
      if (!address) throw new NotFoundError('Pickup address not found');
      await prisma.$transaction([
        prisma.address.updateMany({ where: { userId }, data: { isDefaultPickup: false } }),
        prisma.address.update({ where: { id: address.id }, data: { isDefaultPickup: true } }),
      ]);
    }
    if (input.payoutAccount) await savePayoutAccount(userId, input.payoutAccount);
    if (input.shippingCouriers) await setCouriers(userId, input.shippingCouriers);

    const status = await sellerStatus(userId);
    const missing = Object.entries(status.checklist).filter(([, ok]) => !ok).map(([k]) => k);
    if (missing.length) {
      const labels = { phone: 'phone number', pickupAddress: 'pickup address', payoutAccount: 'payout bank account', couriers: 'courier' };
      throw new BadRequestError(`Before you can sell, add your ${missing.map((m) => labels[m]).join(', ')}.`);
    }
    if (!user.sellerActivatedAt) await prisma.user.update({ where: { id: userId }, data: { sellerActivatedAt: new Date() } });
    return sellerStatus(userId);
  };

  /** Seller checks used by listing and checkout code. */
  const assertSeller = async (userId) => {
    const user = await getUser(userId);
    assertActive(user);
    if (!user.sellerActivatedAt) throw new ForbiddenError('Set up your seller profile before listing items.');
    return user;
  };

  // ── Public profile ────────────────────────────────────────────────────────

  const publicProfile = async (username) => {
    const user = await prisma.user.findUnique({
      where: { username: String(username).toLowerCase() },
      select: {
        id: true, name: true, username: true, avatarUrl: true, createdAt: true, isSuspended: true, sellerActivatedAt: true,
        addresses: { where: { isDefaultPickup: true }, select: { city: true }, take: 1 },
      },
    });
    if (!user || user.isSuspended) throw new NotFoundError('Profile not found');
    const [rating, soldAgg, activeListings, sellerCancellations, completedSales] = await Promise.all([
      prisma.sellerReview.aggregate({ where: { sellerId: user.id }, _avg: { rating: true }, _count: true }),
      prisma.orderItem.aggregate({ where: { order: { sellerId: user.id, status: 'COMPLETED' } }, _sum: { quantity: true } }),
      prisma.product.count({ where: { sellerId: user.id, status: 'ACTIVE' } }),
      prisma.order.count({ where: { sellerId: user.id, status: 'CANCELLED', cancelReason: { in: ['SELLER_CANCELLED', 'SHIP_DEADLINE'] } } }),
      prisma.order.count({ where: { sellerId: user.id, status: 'COMPLETED' } }),
    ]);
    return {
      id: user.id,
      name: user.name,
      username: user.username,
      avatarUrl: user.avatarUrl,
      city: user.addresses[0]?.city ?? null,
      joinedAt: user.createdAt,
      isSeller: !!user.sellerActivatedAt,
      rating: rating._count ? Math.round(rating._avg.rating * 10) / 10 : null,
      ratingCount: rating._count,
      itemsSold: soldAgg._sum.quantity ?? 0,
      completedSales,
      activeListings,
      sellerCancellations,
    };
  };

  return { generateUsername, getUser, assertActive, assertSeller, updateProfile, sellerStatus, setCouriers, savePayoutAccount, activateSeller, publicProfile, toSessionUser };
};
