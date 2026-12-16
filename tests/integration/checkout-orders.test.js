import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, resetDb, createUser, createListing, buyAndPay, balance, flush, prisma } from '../helpers/harness.js';

const t = setup();
after(() => prisma.$disconnect());

describe('checkout & payment', () => {
  let buyer, sellerA, sellerB;
  beforeEach(async () => {
    await resetDb();
    buyer = await createUser({ city: 'Bandung' });
    sellerA = await createUser({ seller: true });
    sellerB = await createUser({ seller: true, city: 'Surabaya' });
  });

  test('one checkout, one order per seller, server-side totals and commission', async () => {
    const a1 = await createListing(sellerA, { price: 100000 });
    const a2 = await createListing(sellerA, { price: 50000 });
    const b1 = await createListing(sellerB, { price: 80000, freeShipping: true });
    const quote = await t.s('checkoutService').quote(buyer.id, { addressId: buyer.address.id, items: [a1, a2, b1].map((p) => ({ productId: p.id, quantity: 1 })) });
    assert.equal(quote.packages.length, 2);
    const pkgB = quote.packages.find((p) => p.seller.id === sellerB.id);
    assert.equal(pkgB.freeShipping, true);
    assert.equal(pkgB.courierOptions[0].fee, 0);

    const { checkout, orders } = await buyAndPay(t, buyer, [a1, a2, b1].map((p) => ({ productId: p.id, quantity: 1 })));
    assert.equal(orders.length, 2);
    const oA = orders.find((o) => o.sellerId === sellerA.id);
    const oB = orders.find((o) => o.sellerId === sellerB.id);
    // A: 1 kg chargeable → fake courier 10.000
    assert.equal(oA.itemsSubtotal, 150000);
    assert.equal(oA.shippingFee, 10000);
    assert.equal(oA.commissionAmount, 7500);
    assert.equal(oA.sellerEarnings, 152500);
    assert.equal(oB.shippingFee, 0);
    assert.equal(oB.shippingCost, 10000);
    assert.equal(oB.sellerEarnings, 76000);
    const fresh = await prisma.checkout.findUnique({ where: { id: checkout.id } });
    assert.equal(fresh.total, 240000);
    assert.equal(fresh.status, 'PAID');
    for (const o of orders) {
      assert.equal(o.status, 'PAID');
      assert.ok(o.shipDeadline > new Date());
    }
    // Snap payload carries every item + shipping and matches the gross amount.
    const payload = t.gateway.created.at(-1);
    assert.equal(payload.transaction_details.gross_amount, 240000);
    assert.equal(payload.item_details.reduce((s, i) => s + i.price * i.quantity, 0), 240000);
    // Stock reserved → sold out.
    assert.equal((await prisma.product.findUnique({ where: { id: a1.id } })).status, 'SOLD_OUT');
    // Sellers and buyer were told.
    assert.ok(t.mailer.sent.some((m) => m.subject?.startsWith('New order')));
    assert.ok(t.mailer.sent.some((m) => m.subject === 'Payment received'));
  });

  test('a tampered shipping fee is rejected', async () => {
    const p = await createListing(sellerA);
    await assert.rejects(
      t.s('checkoutService').create(buyer.id, { addressId: buyer.address.id, items: [{ productId: p.id, quantity: 1 }], packages: [{ sellerId: sellerA.id, courierCode: 'jne', courierService: 'REG', shippingFee: 1 }] }),
      (e) => e.statusCode === 409
    );
    assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).stock, 1);
  });

  test('a courier the seller does not use is rejected', async () => {
    const p = await createListing(sellerA);
    await assert.rejects(
      t.s('checkoutService').create(buyer.id, { addressId: buyer.address.id, items: [{ productId: p.id, quantity: 1 }], packages: [{ sellerId: sellerA.id, courierCode: 'sicepat', courierService: 'REG', shippingFee: 10000 }] }),
      /not available/
    );
  });

  test('cannot buy your own listing or a sold-out item', async () => {
    const own = await createListing(sellerA);
    await assert.rejects(t.s('checkoutService').quote(sellerA.id, { addressId: sellerA.address.id, items: [{ productId: own.id, quantity: 1 }] }), /own listing/);
    const p = await createListing(sellerB);
    await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }]);
    const other = await createUser();
    await assert.rejects(t.s('checkoutService').quote(other.id, { addressId: other.address.id, items: [{ productId: p.id, quantity: 1 }] }), /no longer available/);
  });

  test('duplicate webhooks are applied once', async () => {
    const p = await createListing(sellerA);
    const { checkout } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }]);
    const tx = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id } });
    const before = t.mailer.sent.length;
    await t.s('paymentService').handleNotification(t.gateway.notificationFor(tx.providerOrderId));
    await flush();
    assert.equal(t.mailer.sent.length, before);
    assert.equal(await prisma.orderStatusHistory.count({ where: { status: 'PAID' } }), 1);
  });

  test('forged webhook signatures are refused', async () => {
    const p = await createListing(sellerA);
    const { checkout } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }], { pay: false });
    await t.s('paymentService').createSnapPayment(buyer.id, checkout.id);
    const tx = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id } });
    await assert.rejects(t.s('paymentService').handleNotification({ ...t.gateway.notificationFor(tx.providerOrderId), signature_key: 'x'.repeat(128) }), (e) => e.statusCode === 403);
  });

  test('unpaid checkouts expire and put the stock back on sale', async () => {
    const p = await createListing(sellerA);
    const { checkout } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }], { pay: false });
    assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).status, 'SOLD_OUT');
    await prisma.checkout.update({ where: { id: checkout.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal(await t.s('orderService').runCheckoutExpiry(), 1);
    const product = await prisma.product.findUnique({ where: { id: p.id } });
    assert.equal(product.stock, 1);
    assert.equal(product.status, 'ACTIVE');
    const order = await prisma.order.findFirst({ where: { checkoutId: checkout.id } });
    assert.equal(order.status, 'CANCELLED');
    assert.equal(order.cancelReason, 'UNPAID');
  });

  test('a payment that arrives after expiry goes to the refund balance', async () => {
    const p = await createListing(sellerA);
    const { checkout } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }], { pay: false });
    await t.s('paymentService').createSnapPayment(buyer.id, checkout.id);
    const tx = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id } });
    // Expire without consulting the gateway (simulates the popup still open).
    await t.s('checkoutService').closeUnpaid(checkout.id, { reason: 'UNPAID', actor: 'SYSTEM' });
    t.gateway.pay(tx.providerOrderId);
    await t.s('paymentService').handleNotification(t.gateway.notificationFor(tx.providerOrderId));
    await t.s('paymentService').handleNotification(t.gateway.notificationFor(tx.providerOrderId));
    await flush();
    assert.equal(await balance(buyer.id, 'REFUND'), checkout.total);
  });

  test('cancelling an unpaid checkout expires the Midtrans transaction first', async () => {
    const p = await createListing(sellerA);
    const { checkout, orders } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }], { pay: false });
    await t.s('paymentService').createSnapPayment(buyer.id, checkout.id);
    await t.s('orderService').buyerCancel(buyer.id, orders[0].id);
    const tx = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id } });
    assert.equal(tx.status, 'EXPIRED');
    assert.equal((await prisma.checkout.findUnique({ where: { id: checkout.id } })).status, 'CANCELLED');
  });

  test('a payment that settles while the buyer cancels wins', async () => {
    const p = await createListing(sellerA);
    const { checkout, orders } = await buyAndPay(t, buyer, [{ productId: p.id, quantity: 1 }], { pay: false });
    await t.s('paymentService').createSnapPayment(buyer.id, checkout.id);
    const tx = await prisma.paymentTransaction.findFirst({ where: { checkoutId: checkout.id } });
    t.gateway.pay(tx.providerOrderId);
    await assert.rejects(t.s('orderService').buyerCancel(buyer.id, orders[0].id), /payment just went through/);
    assert.equal((await prisma.order.findUnique({ where: { id: orders[0].id } })).status, 'PAID');
  });
});

describe('order lifecycle', () => {
  let buyer, seller, order, product;
  beforeEach(async () => {
    await resetDb();
    buyer = await createUser();
    seller = await createUser({ seller: true });
    product = await createListing(seller, { price: 200000 });
    ({ orders: [order] } = await buyAndPay(t, buyer, [{ productId: product.id, quantity: 1 }]));
  });

  test('accept → ship → delivered → confirm releases the seller money', async () => {
    const os = t.s('orderService');
    await assert.rejects(os.ship(seller.id, order.id, { trackingNumber: 'JNE123456789' }), /Accept the order first/);
    await os.accept(seller.id, order.id);
    const label = await os.label(seller.id, order.id);
    assert.equal(label.code, order.code);
    assert.equal(label.to.city, buyer.address.city);
    await os.ship(seller.id, order.id, { trackingNumber: 'jne123456789' });
    let o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'SHIPPED');
    assert.equal(o.trackingNumber, 'JNE123456789');
    assert.ok(o.autoCompleteAt > new Date());

    t.shipping.setTracking('JNE123456789', { delivered: true, status: 'DELIVERED', deliveredAt: new Date(), history: [], receiver: 'X' });
    assert.equal(await os.runTrackingBatch(), 1);
    o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'DELIVERED');

    await os.confirmReceived(buyer.id, order.id);
    o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'COMPLETED');
    assert.equal(await balance(seller.id, 'EARNINGS'), o.sellerEarnings);
    assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).soldCount, 1);
    // Completing twice never pays twice.
    assert.equal(await os.complete(order.id, { actor: 'SYSTEM' }), null);
    assert.equal(await balance(seller.id, 'EARNINGS'), o.sellerEarnings);
  });

  test('buyer cancels before acceptance: full refund, item back on sale', async () => {
    await t.s('orderService').buyerCancel(buyer.id, order.id, { reason: 'Changed my mind' });
    const o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'CANCELLED');
    assert.equal(o.cancelReason, 'BUYER_CANCELLED');
    assert.equal(await balance(buyer.id, 'REFUND'), o.total);
    const p = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(p.status, 'ACTIVE');
    assert.equal(p.stock, 1);
  });

  test('after acceptance the buyer must send a request instead of cancelling', async () => {
    await t.s('orderService').accept(seller.id, order.id);
    await assert.rejects(t.s('orderService').buyerCancel(buyer.id, order.id), /cancellation request/);
  });

  test('seller cancellation parks the listing and refunds the buyer', async () => {
    await t.s('orderService').accept(seller.id, order.id);
    await t.s('orderService').sellerCancel(seller.id, order.id, { reason: 'Item got damaged' });
    assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).status, 'INACTIVE');
    assert.equal(await balance(buyer.id, 'REFUND'), order.total);
  });

  test('missed ship deadline: reminders, then automatic cancellation', async () => {
    const os = t.s('orderService');
    await prisma.order.update({ where: { id: order.id }, data: { shipDeadline: new Date(Date.now() + 20 * 3600_000) } });
    await os.runShipDeadlines();
    await flush();
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).shipRemindersSent, 1);
    await os.runShipDeadlines();
    await flush();
    assert.equal(t.mailer.sent.filter((m) => /ship order/i.test(m.subject ?? '')).length, 1, 'reminder is sent once');
    await prisma.order.update({ where: { id: order.id }, data: { shipDeadline: new Date(Date.now() - 1000) } });
    assert.equal(await os.runShipDeadlines(), 1);
    const o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.cancelReason, 'SHIP_DEADLINE');
    assert.equal(await balance(buyer.id, 'REFUND'), o.total);
  });

  test('auto-complete after the confirmation window; extension only once', async () => {
    const os = t.s('orderService');
    await os.accept(seller.id, order.id);
    await os.ship(seller.id, order.id, { trackingNumber: 'JNE000111222' });
    await os.extend(buyer.id, order.id);
    await assert.rejects(os.extend(buyer.id, order.id), /cannot extend/);
    await prisma.order.update({ where: { id: order.id }, data: { autoCompleteAt: new Date(Date.now() - 1000) } });
    assert.equal(await os.runAutoComplete(), 1);
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'COMPLETED');
  });

  test('a tracking number cannot be reused on another order', async () => {
    const os = t.s('orderService');
    await os.accept(seller.id, order.id);
    await os.ship(seller.id, order.id, { trackingNumber: 'JNE999888777' });
    const p2 = await createListing(seller);
    const { orders: [o2] } = await buyAndPay(t, buyer, [{ productId: p2.id, quantity: 1 }]);
    await os.accept(seller.id, o2.id);
    await assert.rejects(os.ship(seller.id, o2.id, { trackingNumber: 'JNE999888777' }), /already used/);
  });

  test('only the right party can act', async () => {
    const os = t.s('orderService');
    const stranger = await createUser();
    await assert.rejects(os.get(stranger.id, order.id), (e) => e.statusCode === 403);
    await assert.rejects(os.accept(buyer.id, order.id), (e) => e.statusCode === 403);
    await assert.rejects(os.confirmReceived(seller.id, order.id), (e) => e.statusCode === 403);
    const view = await os.get(buyer.id, order.id);
    assert.equal(view.commissionAmount, undefined, 'buyers do not see the seller fee');
    assert.deepEqual(view.actions, ['CANCEL']);
  });
});
