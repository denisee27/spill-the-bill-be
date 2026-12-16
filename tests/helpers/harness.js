import './env.js';
import fs from 'fs/promises';
import { buildContainer } from '../../src/container.js';
import prisma from '../../src/infra/db/prisma.js';
import { seedCategories } from '../../prisma/categories.js';
import { computeSignature } from '../../src/infra/payment/midtrans.js';

export { prisma };

/** Fake Midtrans: transactions live in memory; tests "pay" them explicitly. */
export const makeFakeGateway = () => {
  const txs = new Map();
  const gw = {
    clientKey: 'SB-Mid-client-TESTKEY',
    snapJsUrl: 'https://app.sandbox.midtrans.com/snap/snap.js',
    isProduction: false,
    created: [],
    async createSnapTransaction(payload) {
      gw.created.push(payload);
      const id = payload.transaction_details.order_id;
      txs.set(id, { order_id: id, gross_amount: `${payload.transaction_details.gross_amount}.00`, transaction_status: 'pending', status_code: '201', payment_type: 'qris' });
      return { token: `tok-${id}`, redirectUrl: `https://app.sandbox.midtrans.com/snap/v4/redirection/tok-${id}` };
    },
    async getStatus(id) {
      return txs.get(id) ?? null;
    },
    async expire(id) {
      const t = txs.get(id);
      if (!t) return null;
      if (t.transaction_status === 'pending') Object.assign(t, { transaction_status: 'expire', status_code: '407' });
      return t;
    },
    pay(id) {
      const t = txs.get(id);
      Object.assign(t, { transaction_status: 'settlement', status_code: '200' });
      return t;
    },
    notificationFor(id) {
      const t = txs.get(id);
      return { ...t, signature_key: computeSignature(t, process.env.MIDTRANS_SERVER_KEY) };
    },
  };
  return gw;
};

/** Fake courier API: every enabled courier offers REG at a weight-based price. */
export const makeFakeShipping = () => {
  const tracking = new Map();
  return {
    quoteCalls: 0,
    async quote({ couriers, weightGrams }) {
      this.quoteCalls += 1;
      return couriers.map((code) => ({ code, name: code.toUpperCase(), service: 'REG', description: 'Regular', cost: 9000 + (weightGrams / 1000) * 1000, etd: '2-3' }));
    },
    async track({ awb }) {
      return tracking.get(awb) ?? null;
    },
    setTracking(awb, value) {
      tracking.set(awb, value);
    },
    async searchDestination() { return []; },
  };
};

export const makeFakeMailer = () => {
  const sent = [];
  return { sent, sendActionEmail: async (m) => { sent.push(m); }, sendOtpEmail: async () => {}, sendMail: async () => {} };
};

export const makeFakeRealtime = () => {
  const events = [];
  return { events, attach() {}, toUser(userId, event, payload) { events.push({ userId, event, payload }); }, toAdmins(event, payload) { events.push({ admins: true, event, payload }); } };
};

export const makeFakeFfmpeg = () => ({
  isAvailable: async () => true,
  probe: async () => ({ durationSec: 12, width: 720, height: 1280, hasVideo: true }),
  transcode: async (input, output) => fs.writeFile(output, Buffer.from('fake-mp4')),
  poster: async () => { throw new Error('no poster'); },
});

/** Fresh container wired to fakes. Notifications are awaited so tests can assert on them. */
export const setup = () => {
  const gateway = makeFakeGateway();
  const shipping = makeFakeShipping();
  const mailer = makeFakeMailer();
  const realtime = makeFakeRealtime();
  const container = buildContainer({ midtransGateway: gateway, shippingService: shipping, mailer, realtime, ffmpeg: makeFakeFfmpeg() });
  const s = (name) => container.resolve(name);
  return { container, s, gateway, shipping, mailer, realtime };
};

const TABLES = [
  'User', 'Checkout', 'Order', 'OrderItem', 'OrderStatusHistory', 'PaymentTransaction', 'Product', 'ProductMedia', 'Offer', 'OfferEvent', 'OfferLimit',
  'Case', 'CaseMessage', 'ProductReview', 'SellerReview', 'WalletTransaction', 'Withdrawal', 'Notification', 'ListingReport', 'ApiCache', 'Cart', 'CartItem', 'Address', 'PayoutAccount', 'Favorite', 'ProductView',
];

export const resetDb = async () => {
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`);
  await seedCategories(prisma);
  await prisma.platformSetting.upsert({ where: { id: 1 }, update: { commissionPercent: 5, withdrawalFee: 5000, minWithdrawal: 50000, enabledCouriers: ['jne', 'jnt', 'sicepat'], holidays: [] }, create: { id: 1, enabledCouriers: ['jne', 'jnt', 'sicepat'] } });
  return { leaf: await prisma.category.findUnique({ where: { slug: 'women-tops' } }), parent: await prisma.category.findUnique({ where: { slug: 'women' } }) };
};

let n = 0;
export const createUser = async ({ seller = false, admin = false, city = 'Jakarta Selatan', name } = {}) => {
  n += 1;
  const tag = `${Date.now().toString(36)}${n}`;
  const user = await prisma.user.create({
    data: {
      email: `u${tag}@example.com`,
      username: `u${tag}`,
      password: 'x',
      name: name ?? `User ${n}`,
      phone: '081234567890',
      role: admin ? 'ADMIN' : 'USER',
      isVerified: true,
      ...(seller ? { sellerActivatedAt: new Date(), shippingCouriers: ['jne', 'jnt'] } : {}),
    },
  });
  const address = await prisma.address.create({
    data: { userId: user.id, label: 'Home', recipientName: user.name, phone: '081234567890', street: 'Jl. Test No. 1', city, province: 'DKI Jakarta', postalCode: '12345', isDefault: true, isDefaultPickup: true },
  });
  if (seller) await prisma.payoutAccount.create({ data: { userId: user.id, bankName: 'BCA', accountNumber: '1234567890', accountHolder: user.name } });
  return { ...user, address };
};

export const createListing = async (seller, overrides = {}) => {
  const category = await prisma.category.findUnique({ where: { slug: 'women-tops' } });
  const p = await prisma.product.create({
    data: {
      sellerId: seller.id, name: overrides.name ?? 'Vintage denim jacket', slug: `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      description: 'A lovely jacket in great condition, worn twice.', categoryId: category.id, condition: 'GOOD', price: 100000, stock: 1,
      weightGrams: 500, lengthCm: 20, widthCm: 15, heightCm: 5, negotiable: true, freeShipping: false, status: 'ACTIVE',
      ...overrides,
    },
  });
  await prisma.productMedia.create({ data: { ownerId: seller.id, productId: p.id, type: 'IMAGE', status: 'READY', url: `media/${p.id}.webp`, posterUrl: `media/${p.id}-thumb.webp` } });
  return p;
};

export const uploadImageMedia = (ownerId) =>
  prisma.productMedia.create({ data: { ownerId, type: 'IMAGE', status: 'READY', url: `media/${Math.random().toString(36).slice(2)}.webp` } });

/** Let fire-and-forget notifications settle. */
export const flush = () => new Promise((r) => setTimeout(r, 30));

/** Checkout + pay through the fake gateway webhook. Returns { checkout, orders }. */
export const buyAndPay = async (t, buyer, items, { pay = true } = {}) => {
  const quote = await t.s('checkoutService').quote(buyer.id, { addressId: buyer.address.id, items });
  const packages = quote.packages.map((p) => ({ sellerId: p.seller.id, courierCode: p.courierOptions[0].code, courierService: p.courierOptions[0].service, shippingFee: p.courierOptions[0].fee }));
  const checkout = await t.s('checkoutService').create(buyer.id, { addressId: buyer.address.id, items, packages });
  if (pay) {
    await t.s('paymentService').createSnapPayment(buyer.id, checkout.id);
    const txRow = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id }, orderBy: { createdAt: 'desc' } });
    t.gateway.pay(txRow.providerOrderId);
    await t.s('paymentService').handleNotification(t.gateway.notificationFor(txRow.providerOrderId));
    await flush();
  }
  const orders = await prisma.order.findMany({ where: { checkoutId: checkout.id }, include: { items: true }, orderBy: { createdAt: 'asc' } });
  return { checkout, orders };
};

export const balance = async (userId, bucket) => (await prisma.walletTransaction.aggregate({ where: { userId, bucket }, _sum: { amount: true } }))._sum.amount ?? 0;
