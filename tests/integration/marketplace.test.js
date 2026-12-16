import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { setup, resetDb, createUser, createListing, buyAndPay, balance, flush, prisma } from '../helpers/harness.js';

const t = setup();
after(() => prisma.$disconnect());

const png = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 80, b: 120 } } }).png().toBuffer();
const asFile = async (buffer, mimetype = 'image/png') => ({ buffer, mimetype, size: buffer.length, originalname: 'photo.png' });

describe('accounts, seller onboarding & profiles', () => {
  let user;
  beforeEach(async () => {
    await resetDb();
    user = await createUser();
  });

  test('seller activation needs phone, pickup address, bank account and a courier', async () => {
    const acc = t.s('accountService');
    await prisma.user.update({ where: { id: user.id }, data: { phone: null } });
    await assert.rejects(acc.activateSeller(user.id), /phone number, payout bank account, courier/);
    await assert.rejects(acc.activateSeller(user.id, { payoutAccount: { bankName: 'BCA', accountNumber: '123', accountHolder: 'Me', confirmed: true } }), /6–20 digits/);
    await assert.rejects(acc.activateSeller(user.id, { payoutAccount: { bankName: 'BCA', accountNumber: '1234567890', accountHolder: 'Me' } }), /confirm/);
    const status = await acc.activateSeller(user.id, {
      phone: '0812 3456 7890',
      pickupAddressId: user.address.id,
      payoutAccount: { bankName: 'BCA', accountNumber: '1234567890', accountHolder: 'Me Myself', confirmed: true },
      shippingCouriers: ['jne', 'tiki-not-enabled'],
    });
    assert.equal(status.isSeller, true);
    assert.deepEqual(status.shippingCouriers, ['jne']);
    // First save has no hold; changing the account starts a 24h hold.
    assert.equal(status.payoutAccount.holdUntil, null);
    const changed = await acc.savePayoutAccount(user.id, { bankName: 'BCA', accountNumber: '9999999999', accountHolder: 'Me Myself', confirmed: true });
    assert.ok(changed.holdUntil > new Date(Date.now() + 23 * 3600_000));
    const same = await acc.savePayoutAccount(user.id, { bankName: 'BCA', accountNumber: '9999999999', accountHolder: 'Me Myself', confirmed: true });
    assert.ok(same.holdUntil, 'saving the same details keeps the existing hold');
  });

  test('listing needs an activated seller', async () => {
    await assert.rejects(t.s('listingService').create(user.id, {}), /seller profile/);
  });

  test('username rules and 30-day cooldown', async () => {
    const acc = t.s('accountService');
    const other = await createUser();
    await assert.rejects(acc.updateProfile(user.id, { username: 'ab' }), /3–20/);
    await assert.rejects(acc.updateProfile(user.id, { username: 'Bad Name' }), /3–20/);
    await assert.rejects(acc.updateProfile(user.id, { username: 'admin' }), /reserved/);
    await assert.rejects(acc.updateProfile(user.id, { username: other.username }), /taken/);
    const u = await acc.updateProfile(user.id, { username: 'Thrift_Queen' });
    assert.equal(u.username, 'thrift_queen');
    await assert.rejects(acc.updateProfile(user.id, { username: 'thrift_king' }), /change your username again/);
    await assert.rejects(acc.updateProfile(user.id, { email: 'x@y.z' }), /Unrecognized/);
  });

  test('public profile counts sales, ratings and cancellations; suspended profiles are hidden', async () => {
    const seller = await createUser({ seller: true });
    const buyer = await createUser();
    const p = await createListing(seller);
    await createListing(seller, { name: 'Second item listed here' });
    const { orders } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }]);
    await t.s('orderService').accept(seller.id, orders[0].id);
    await t.s('orderService').ship(seller.id, orders[0].id, { trackingNumber: 'JNE424242424' });
    await t.s('orderService').confirmReceived(buyer.id, orders[0].id);
    await t.s('reviewService').submit(buyer.id, orders[0].id, { seller: { rating: 4, comment: 'Fast shipping!' }, items: [{ orderItemId: orders[0].items[0].id, rating: 5 }] });
    const prof = await t.s('accountService').publicProfile(seller.username.toUpperCase());
    assert.equal(prof.itemsSold, 1);
    assert.equal(prof.completedSales, 1);
    assert.equal(prof.activeListings, 1);
    assert.equal(prof.rating, 4);
    assert.equal(prof.ratingCount, 1);
    assert.equal(prof.city, 'Jakarta Selatan');
    await prisma.user.update({ where: { id: seller.id }, data: { isSuspended: true } });
    await assert.rejects(t.s('accountService').publicProfile(seller.username), /not found/);
  });
});

describe('listings & media', () => {
  let seller, leaf, parent;
  beforeEach(async () => {
    ({ leaf, parent } = await resetDb());
    seller = await createUser({ seller: true });
  });

  const validInput = (mediaIds) => ({
    name: 'Y2K baby tee, pink', description: 'Cropped baby tee from 2003, fits S–M. No stains.', categoryId: leaf.id, condition: 'LIKE_NEW',
    brand: 'Bershka', size: 'S', price: '75000', stock: 2, hasFlaws: false, negotiable: true, freeShipping: false, weightGrams: 200, packageSize: 'SMALL', mediaIds,
  });

  test('images are converted to WebP (max 1600px) with a thumbnail', async () => {
    const [m] = await t.s('mediaService').uploadImages(seller.id, [await asFile(await png(2400, 1200))]);
    assert.equal(m.status, 'READY');
    assert.equal(m.width, 1600);
    assert.equal(m.height, 800);
    assert.match(m.url, /\.webp$/);
    assert.match(m.posterUrl, /-thumb\.webp$/);
    await assert.rejects(t.s('mediaService').uploadImages(seller.id, [await asFile(Buffer.from('nope'), 'image/png')]), /could not be read/);
    await assert.rejects(t.s('mediaService').uploadImages(seller.id, [await asFile(Buffer.from('x'), 'image/gif')]), /JPG, PNG or WebP/);
    const nine = await Promise.all(Array.from({ length: 9 }, async () => asFile(await png(10, 10))));
    await assert.rejects(t.s('mediaService').uploadImages(seller.id, nine), /Up to 8/);
  });

  test('videos are probed, queued and transcoded', async () => {
    const tmp = path.join(os.tmpdir(), `stb-test-${Date.now()}.mp4`);
    await fs.writeFile(tmp, 'raw');
    const v = await t.s('mediaService').uploadVideo(seller.id, { path: tmp, mimetype: 'video/mp4', size: 1000 });
    assert.equal(v.status, 'PROCESSING');
    for (let i = 0; i < 50; i += 1) {
      const row = await prisma.productMedia.findUnique({ where: { id: v.id } });
      if (row.status !== 'PROCESSING') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const row = await prisma.productMedia.findUnique({ where: { id: v.id } });
    assert.equal(row.status, 'READY');
    assert.match(row.url, /\.mp4$/);
    const tooBig = path.join(os.tmpdir(), `stb-test-big-${Date.now()}.mp4`);
    await fs.writeFile(tooBig, 'raw');
    await assert.rejects(t.s('mediaService').uploadVideo(seller.id, { path: tooBig, mimetype: 'video/mp4', size: 51 * 1024 * 1024 }), /50 MB/);
    await assert.rejects(fs.access(tooBig), 'rejected upload is deleted');
  });

  test('create, edit, hide and delete a listing', async () => {
    const ls = t.s('listingService');
    const img = await t.s('mediaService').uploadImages(seller.id, [await asFile(await png(800, 800))]);
    await assert.rejects(ls.create(seller.id, { ...validInput([img[0].id]), categoryId: parent.id }), /subcategory|leaf|specific/i);
    await assert.rejects(ls.create(seller.id, { ...validInput([img[0].id]), description: 'DM me on WA 081234567890 for more pics' }), /remove the/);
    await assert.rejects(ls.create(seller.id, { ...validInput([img[0].id]), price: 999 }), /at least Rp1.000/);
    await assert.rejects(ls.create(seller.id, { ...validInput([]) }), /at least one photo/);
    // Flaw disclosure is mandatory; flaws need a real description.
    await assert.rejects(ls.create(seller.id, { ...validInput([img[0].id]), hasFlaws: undefined }), /whether the item has any flaws/);
    await assert.rejects(ls.create(seller.id, { ...validInput([img[0].id]), hasFlaws: true, flawNotes: 'stain' }), /Describe each flaw/);
    await assert.rejects(ls.create(seller.id, { ...validInput([img[0].id]), hasFlaws: true, flawNotes: 'Stain on sleeve, WA 081234567890' }), /remove the/);
    const created = await ls.create(seller.id, validInput([img[0].id]));
    assert.equal((await ls.detail(created.slug)).hasFlaws, false);
    await assert.rejects(ls.update(seller.id, created.id, { hasFlaws: true }), /Describe each flaw/);
    await ls.update(seller.id, created.id, { hasFlaws: true, flawNotes: 'Tiny pull on the back hem, see photo 2.' });
    assert.equal((await ls.detail(created.slug)).flawNotes, 'Tiny pull on the back hem, see photo 2.');
    await ls.update(seller.id, created.id, { hasFlaws: false });
    assert.equal((await ls.detail(created.slug)).flawNotes, null);
    const d = await ls.detail(created.slug);
    assert.equal(d.price, 75000);
    assert.equal(d.packageSize, 'SMALL');
    assert.equal(d.media.length, 1);
    assert.equal(d.category.parent.slug, 'women');

    // Someone else's upload cannot be attached.
    const other = await createUser({ seller: true });
    const foreign = await t.s('mediaService').uploadImages(other.id, [await asFile(await png(50, 50))]);
    await assert.rejects(ls.update(seller.id, created.id, { mediaIds: [foreign[0].id] }), /your own uploads/);
    await assert.rejects(ls.update(other.id, created.id, { price: 1000 }), /not your listing/);

    await ls.update(seller.id, created.id, { price: 70000, packageSize: 'CUSTOM', lengthCm: 33, widthCm: 21, heightCm: 9 });
    assert.equal((await ls.detail(created.id)).packageSize, 'CUSTOM');

    await ls.setStatus(seller.id, created.id, 'INACTIVE');
    await assert.rejects(ls.detail(created.id), /not available/);
    assert.equal((await ls.detail(created.id, seller.id)).viewer.isOwner, true);
    await ls.setStatus(seller.id, created.id, 'ACTIVE');
    await ls.remove(seller.id, created.id);
    assert.equal(await prisma.product.count({ where: { id: created.id } }), 0);
  });

  test('a listing with an order in progress cannot be deleted; stock edit re-lists sold-out items', async () => {
    const buyer = await createUser();
    const p = await createListing(seller, { stock: 1 });
    await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }]);
    await assert.rejects(t.s('listingService').remove(seller.id, p.id), /order in progress/);
    assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).status, 'SOLD_OUT');
    await t.s('listingService').update(seller.id, p.id, { stock: 3 });
    assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).status, 'ACTIVE');
  });

  test('browse filters, hides suspended sellers and sorts', async () => {
    const a = await createListing(seller, { name: 'Levis 501 vintage jeans', price: 250000, brand: 'Levis', condition: 'GOOD' });
    const b = await createListing(seller, { name: 'Converse high tops', price: 120000, freeShipping: true, condition: 'NEW' });
    const shady = await createUser({ seller: true });
    await createListing(shady, { name: 'Levis jacket from a suspended seller' });
    await prisma.user.update({ where: { id: shady.id }, data: { isSuspended: true } });
    const ls = t.s('listingService');
    assert.deepEqual((await ls.browse({ q: 'levis' })).items.map((i) => i.id), [a.id]);
    assert.deepEqual((await ls.browse({ freeShipping: 'true' })).items.map((i) => i.id), [b.id]);
    assert.deepEqual((await ls.browse({ condition: 'NEW,LIKE_NEW' })).items.map((i) => i.id), [b.id]);
    assert.deepEqual((await ls.browse({ sort: 'price_asc' })).items.map((i) => i.id), [b.id, a.id]);
    assert.equal((await ls.browse({ category: 'women' })).total, 2);
    assert.equal((await ls.browse({ seller: seller.username })).total, 2);
    assert.equal((await ls.browse({ maxPrice: 200000 })).total, 1);
  });

  test('reports: one per user per listing, never on your own', async () => {
    const p = await createListing(seller);
    const reporter = await createUser();
    await assert.rejects(t.s('listingService').report(seller.id, p.id, { reason: 'SPAM' }), /own listing/);
    await t.s('listingService').report(reporter.id, p.id, { reason: 'SPAM' });
    await t.s('listingService').report(reporter.id, p.id, { reason: 'COUNTERFEIT', details: 'Fake logo' });
    assert.equal(await prisma.listingReport.count({ where: { productId: p.id } }), 1);
  });
});

describe('wallet & withdrawals', () => {
  let seller, buyer, admin;
  beforeEach(async () => {
    await resetDb();
    seller = await createUser({ seller: true });
    buyer = await createUser();
    admin = await createUser({ admin: true });
  });

  const credit = (userId, bucket, amount) => t.s('walletService').post(prisma, { userId, bucket, type: 'ADJUSTMENT', amount, key: `test:${userId}:${bucket}:${amount}:${Math.random()}` });

  test('seller withdrawal: minimum, fee, balance and admin payout with receipt', async () => {
    const ws = t.s('walletService');
    await credit(seller.id, 'EARNINGS', 120000);
    await assert.rejects(ws.requestWithdrawal(seller.id, { bucket: 'EARNINGS', amount: 49000 }), /minimum withdrawal is Rp50\.000/);
    await assert.rejects(ws.requestWithdrawal(seller.id, { bucket: 'EARNINGS', amount: 130000 }), /available balance is Rp120\.000/);
    const w = await ws.requestWithdrawal(seller.id, { bucket: 'EARNINGS', amount: 100000 });
    assert.equal(w.fee, 5000);
    assert.equal(w.netAmount, 95000);
    assert.equal(await balance(seller.id, 'EARNINGS'), 20000);
    const sum = await ws.summary(seller.id);
    assert.equal(sum.earnings.pendingWithdrawal, 100000);
    await assert.rejects(ws.markPaid(admin.id, w.id, {}), /receipt/);
    await ws.markPaid(admin.id, w.id, { proofUrl: 'withdrawals/receipt.webp' });
    await assert.rejects(ws.markPaid(admin.id, w.id, { proofUrl: 'withdrawals/receipt.webp' }), /already processed/);
    await assert.rejects(ws.reject(admin.id, w.id, { reason: 'Wrong account' }), /already processed/);
    assert.equal(await balance(seller.id, 'EARNINGS'), 20000);
  });

  test('refund balance withdrawals are free with no minimum; rejection returns the money', async () => {
    const ws = t.s('walletService');
    await credit(buyer.id, 'REFUND', 15000);
    await assert.rejects(ws.requestWithdrawal(buyer.id, { bucket: 'REFUND', amount: 15000 }), /bank account/);
    await t.s('accountService').savePayoutAccount(buyer.id, { bankName: 'BRI', accountNumber: '0011223344', accountHolder: 'Buyer', confirmed: true });
    const w = await ws.requestWithdrawal(buyer.id, { bucket: 'REFUND', amount: 15000 });
    assert.equal(w.fee, 0);
    assert.equal(w.netAmount, 15000);
    assert.equal(await balance(buyer.id, 'REFUND'), 0);
    await assert.rejects(ws.reject(admin.id, w.id, { reason: 'x' }), /at least 5/);
    await ws.reject(admin.id, w.id, { reason: 'Account name does not match' });
    assert.equal(await balance(buyer.id, 'REFUND'), 15000);
  });

  test('bank account change blocks withdrawals for 24 hours', async () => {
    await credit(seller.id, 'EARNINGS', 100000);
    await t.s('accountService').savePayoutAccount(seller.id, { bankName: 'Mandiri', accountNumber: '5555555555', accountHolder: 'Seller', confirmed: true });
    await assert.rejects(t.s('walletService').requestWithdrawal(seller.id, { bucket: 'EARNINGS', amount: 60000 }), /paused for 24 hours/);
  });

  test('concurrent withdrawals cannot overdraw the balance', async () => {
    await credit(seller.id, 'EARNINGS', 100000);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => t.s('walletService').requestWithdrawal(seller.id, { bucket: 'EARNINGS', amount: 60000 })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await balance(seller.id, 'EARNINGS'), 40000);
  });

  test('suspended users cannot withdraw', async () => {
    await credit(seller.id, 'EARNINGS', 100000);
    await prisma.user.update({ where: { id: seller.id }, data: { isSuspended: true } });
    await assert.rejects(t.s('walletService').requestWithdrawal(seller.id, { bucket: 'EARNINGS', amount: 60000 }), /suspended/);
  });
});

describe('reviews', () => {
  let seller, buyer, order;
  beforeEach(async () => {
    await resetDb();
    seller = await createUser({ seller: true });
    buyer = await createUser();
    const p1 = await createListing(seller);
    const p2 = await createListing(seller, { name: 'Matching denim skirt' });
    ({ orders: [order] } = await buyAndPay(t, buyer, [p1, p2].map((p) => ({ productId: p.id, quantity: 1 }))));
  });

  const form = (o, rating = 5) => ({ seller: { rating, comment: 'Lovely seller' }, items: o.items.map((i) => ({ orderItemId: i.id, rating, comment: 'As described' })) });

  test('only after completion, every item rated, once, within 30 days', async () => {
    const rs = t.s('reviewService');
    await assert.rejects(rs.submit(buyer.id, order.id, form(order)), /after it is completed/);
    await t.s('orderService').accept(seller.id, order.id);
    await t.s('orderService').ship(seller.id, order.id, { trackingNumber: 'JNE808080808' });
    await t.s('orderService').confirmReceived(buyer.id, order.id);
    await assert.rejects(rs.submit(seller.id, order.id, form(order)), /not your order/);
    await assert.rejects(rs.submit(buyer.id, order.id, { ...form(order), items: form(order).items.slice(0, 1) }), /Rate every item/);
    await assert.rejects(rs.submit(buyer.id, order.id, { ...form(order), seller: { rating: 5, comment: 'chat me at wa.me/628123456789' } }), /remove the/);
    await rs.submit(buyer.id, order.id, form(order, 4));
    await assert.rejects(rs.submit(buyer.id, order.id, form(order)), /already reviewed/);
    const pr = await rs.forProduct(order.items[0].productId);
    assert.equal(pr.total, 1);
    assert.equal(pr.average, 4);
    const sr = await rs.forSeller(seller.username);
    assert.equal(sr.distribution[4], 1);
  });

  test('review window closes after 30 days', async () => {
    await prisma.order.update({ where: { id: order.id }, data: { status: 'COMPLETED', completedAt: new Date(Date.now() - 31 * 86400_000) } });
    await assert.rejects(t.s('reviewService').submit(buyer.id, order.id, form(order)), /within 30 days/);
  });
});

describe('superadmin', () => {
  let admin, seller, buyer;
  beforeEach(async () => {
    await resetDb();
    admin = await createUser({ admin: true });
    seller = await createUser({ seller: true });
    buyer = await createUser();
  });

  test('metrics reflect paid volume, escrow, commission and queues', async () => {
    const p = await createListing(seller, { price: 100000 });
    const { orders } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }]);
    let m = await t.s('adminService').metrics({});
    assert.equal(m.money.paidOrders, 1);
    assert.equal(m.money.paidVolume, orders[0].total);
    assert.equal(m.money.escrow, orders[0].total);
    await t.s('orderService').accept(seller.id, orders[0].id);
    await t.s('orderService').ship(seller.id, orders[0].id, { trackingNumber: 'JNE919191919' });
    await t.s('orderService').confirmReceived(buyer.id, orders[0].id);
    m = await t.s('adminService').metrics({});
    assert.equal(m.money.escrow, 0);
    assert.equal(m.money.commissionEarned, 5000);
    assert.equal(m.money.sellerBalances, orders[0].sellerEarnings);
    assert.ok(m.series.length >= 1);
    assert.equal(m.topSellers[0].username, seller.username);
  });

  test('suspension hides listings and closes offers; admins cannot be suspended', async () => {
    const p = await createListing(seller);
    const offer = await t.s('offerService').create(buyer.id, p.id, 80000);
    await assert.rejects(t.s('adminService').setSuspended(admin.id, admin.id, { suspended: true, reason: 'test reason' }), /yourself/);
    await assert.rejects(t.s('adminService').setSuspended(admin.id, seller.id, { suspended: true }), /reason/);
    await t.s('adminService').setSuspended(admin.id, seller.id, { suspended: true, reason: 'Selling counterfeits' });
    assert.equal((await t.s('listingService').browse({})).total, 0);
    assert.equal((await prisma.offer.findUnique({ where: { id: offer.id } })).status, 'CANCELLED');
    await assert.rejects(t.s('listingService').create(seller.id, {}), /suspended/);
    await assert.rejects(t.s('offerService').create(seller.id, p.id, 80000), /suspended|own listing/);
    await t.s('adminService').setSuspended(admin.id, seller.id, { suspended: false });
    assert.equal((await t.s('listingService').browse({})).total, 1);
  });

  test('take down a reported listing, then restore it as inactive', async () => {
    const p = await createListing(seller);
    await t.s('listingService').report(buyer.id, p.id, { reason: 'COUNTERFEIT' });
    const reported = await t.s('adminService').listListings({ reported: 'true' });
    assert.equal(reported.total, 1);
    await t.s('adminService').takeDown(p.id, { reason: 'Counterfeit branded item' });
    await assert.rejects(t.s('listingService').detail(p.id), /not available/);
    await assert.rejects(t.s('listingService').update(seller.id, p.id, { price: 5000 }), /taken down/);
    await assert.rejects(t.s('listingService').setStatus(seller.id, p.id, 'ACTIVE'), /taken down/);
    assert.equal((await t.s('adminService').listListings({ reported: 'true' })).total, 0);
    const r = await t.s('adminService').restore(p.id);
    assert.equal(r.status, 'INACTIVE');
    await flush();
  });

  test('settings validation', async () => {
    const ss = t.s('settingsService');
    await assert.rejects(ss.update({ commissionPercent: 150 }));
    const s = await ss.update({ commissionPercent: 7 });
    assert.equal(s.commissionPercent, 7);
  });
});
