import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, resetDb, createUser, createListing, buyAndPay, prisma } from '../helpers/harness.js';

const t = setup();
const offers = () => t.s('offerService');
after(() => prisma.$disconnect());

describe('offers', () => {
  let buyer, seller, other, product;
  beforeEach(async () => {
    await resetDb();
    buyer = await createUser();
    other = await createUser();
    seller = await createUser({ seller: true });
    product = await createListing(seller, { price: 100000 });
  });

  test('offer must be at most 70% off and below the price; one open offer per buyer', async () => {
    await assert.rejects(offers().create(buyer.id, product.id, 29999), /more than 70% off/);
    await assert.rejects(offers().create(buyer.id, product.id, 100000), /just buy it/);
    await assert.rejects(offers().create(buyer.id, product.id, 60000.5), /whole Rupiah/);
    await assert.rejects(offers().create(seller.id, product.id, 60000), /own listing/);
    const o = await offers().create(buyer.id, product.id, 50000);
    assert.equal(o.status, 'PENDING_SELLER');
    assert.deepEqual(o.actions, ['END']);
    await assert.rejects(offers().create(buyer.id, product.id, 60000), /already have an open negotiation/);
    // Another buyer can negotiate in parallel.
    await offers().create(other.id, product.id, 70000);
  });

  test('non-negotiable listings refuse offers', async () => {
    const fixed = await createListing(seller, { negotiable: false });
    await assert.rejects(offers().create(buyer.id, fixed.id, 80000), /not negotiable/);
  });

  test('counter-offers converge and stop after 3', async () => {
    const o = await offers().create(buyer.id, product.id, 60000);
    // Seller counter must be strictly between 60.000 and 100.000.
    await assert.rejects(offers().respond(seller.id, o.id, 'COUNTER', 60000), /between/);
    await assert.rejects(offers().respond(seller.id, o.id, 'COUNTER', 100000), /between/);
    // Buyer cannot respond on the seller's turn.
    await assert.rejects(offers().respond(buyer.id, o.id, 'COUNTER', 70000), /no longer be changed/);
    let s = await offers().respond(seller.id, o.id, 'COUNTER', 90000);
    assert.equal(s.status, 'PENDING_BUYER');
    assert.equal(s.counterCount, 1);
    const view = await offers().get(buyer.id, o.id);
    assert.equal(view.counterFloor, 60001);
    // Buyer counter must sit between their last offer (60.000) and the seller's counter (90.000).
    await assert.rejects(offers().respond(buyer.id, o.id, 'COUNTER', 59000), /between/);
    await assert.rejects(offers().respond(buyer.id, o.id, 'COUNTER', 90000), /between/);
    s = await offers().respond(buyer.id, o.id, 'COUNTER', 75000);
    assert.equal(s.counterCount, 2);
    s = await offers().respond(seller.id, o.id, 'COUNTER', 85000);
    assert.equal(s.counterCount, 3);
    assert.deepEqual(s.actions, []); // seller waits now
    const buyerView = await offers().get(buyer.id, o.id);
    assert.deepEqual(buyerView.actions, ['ACCEPT', 'END']);
    await assert.rejects(offers().respond(buyer.id, o.id, 'COUNTER', 80000), /no longer be changed/);
    const accepted = await offers().respond(buyer.id, o.id, 'ACCEPT');
    assert.equal(accepted.status, 'ACCEPTED');
    assert.equal(accepted.dealPrice, 85000);
    assert.equal((await offers().get(seller.id, o.id)).events.length, 5);
  });

  test('3 rejections lock the buyer out of that listing for 24 hours', async () => {
    for (let i = 0; i < 3; i += 1) {
      const o = await offers().create(buyer.id, product.id, 60000 + i * 1000);
      await offers().respond(seller.id, o.id, 'REJECT');
    }
    await assert.rejects(offers().create(buyer.id, product.id, 70000), (e) => e.statusCode === 429);
    const limit = await prisma.offerLimit.findUnique({ where: { buyerId_productId: { buyerId: buyer.id, productId: product.id } } });
    const hours = (limit.lockedUntil - Date.now()) / 3600_000;
    assert.ok(hours > 23.9 && hours <= 24);
    // Lock is per listing.
    const second = await createListing(seller, { price: 100000 });
    await offers().create(buyer.id, second.id, 70000);
    // After 24h the buyer may try again.
    await prisma.offerLimit.update({ where: { buyerId_productId: { buyerId: buyer.id, productId: product.id } }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    await offers().create(buyer.id, product.id, 70000);
  });

  test('accepted deal is used at checkout; first payer wins and other offers close', async () => {
    const mine = await offers().create(buyer.id, product.id, 80000);
    await offers().respond(seller.id, mine.id, 'ACCEPT');
    const theirs = await offers().create(other.id, product.id, 70000);

    // Cart and quote use the deal price.
    await t.s('cartService').add(buyer.id, product.id, 1);
    const cart = await t.s('cartService').get(buyer.id);
    const line = cart.sellers[0].items[0];
    assert.equal(line.unitPrice, 80000);

    const { orders } = await buyAndPay(t, buyer, [{ productId: product.id, quantity: 1 }]);
    assert.equal(orders[0].items[0].unitPrice, 80000);
    assert.equal(orders[0].items[0].listPrice, 100000);
    assert.equal(orders[0].items[0].offerId, mine.id);
    assert.equal(orders[0].itemsSubtotal, 80000);
    assert.equal((await prisma.offer.findUnique({ where: { id: mine.id } })).status, 'COMPLETED');
    assert.equal((await prisma.offer.findUnique({ where: { id: theirs.id } })).status, 'CANCELLED');
    // Cart cleared.
    assert.equal(await t.s('cartService').count(buyer.id), 0);
  });

  test('deal price never exceeds a lowered list price', async () => {
    const o = await offers().create(buyer.id, product.id, 90000);
    await offers().respond(seller.id, o.id, 'ACCEPT');
    await prisma.product.update({ where: { id: product.id }, data: { price: 85000 } });
    const { orders } = await buyAndPay(t, buyer, [{ productId: product.id, quantity: 1 }]);
    assert.equal(orders[0].items[0].unitPrice, 85000);
  });

  test('either side can cancel an accepted deal; buyer can end a negotiation', async () => {
    const o = await offers().create(buyer.id, product.id, 80000);
    await offers().respond(seller.id, o.id, 'ACCEPT');
    const c = await offers().respond(seller.id, o.id, 'CANCEL');
    assert.equal(c.status, 'CANCELLED');
    const o2 = await offers().create(buyer.id, product.id, 81000);
    const e = await offers().respond(buyer.id, o2.id, 'END');
    assert.equal(e.status, 'ENDED');
    await assert.rejects(offers().respond(other.id, o2.id, 'END'), /not your negotiation/);
  });

  test('pending offers expire after 7 days', async () => {
    const o = await offers().create(buyer.id, product.id, 80000);
    await prisma.offer.update({ where: { id: o.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await assert.rejects(offers().respond(seller.id, o.id, 'ACCEPT'), /expired/);
    assert.equal(await offers().expireDue(), 1);
    assert.equal((await prisma.offer.findUnique({ where: { id: o.id } })).status, 'EXPIRED');
    assert.equal(await offers().expireDue(), 0);
  });

  test('viewer context reflects negotiation state', async () => {
    let ctx = await offers().viewerContext(buyer.id, product);
    assert.equal(ctx.canOffer, true);
    assert.equal(ctx.minimumOffer, 30000);
    assert.equal(ctx.maxDiscountPercent, 70);
    const o = await offers().create(buyer.id, product.id, 80000);
    await offers().respond(seller.id, o.id, 'ACCEPT');
    ctx = await offers().viewerContext(buyer.id, product);
    assert.equal(ctx.canOffer, false);
    assert.equal(ctx.dealPrice, 80000);
  });

  test('inbox lists offers per role with reply counts', async () => {
    await offers().create(buyer.id, product.id, 80000);
    await offers().create(other.id, product.id, 70000);
    const selling = await offers().list(seller.id, { role: 'selling', status: 'active' });
    assert.equal(selling.total, 2);
    assert.equal(selling.needsReply, 2);
    const buying = await offers().list(buyer.id, { role: 'buying' });
    assert.equal(buying.total, 1);
    assert.equal(buying.needsReply, 0);
  });
});
