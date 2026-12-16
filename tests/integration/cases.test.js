import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, resetDb, createUser, createListing, buyAndPay, balance, flush, prisma } from '../helpers/harness.js';

const t = setup();
const cases = () => t.s('caseService');
const os = () => t.s('orderService');
after(() => prisma.$disconnect());

const PHOTO = 'uploads/cases/photo-1.webp';
const VIDEO = 'uploads/cases/unboxing-1.mp4';
let resiN = 0;

describe('cancellation & return requests', () => {
  let buyer, seller, admin, product, order;
  const paidOrder = async () => {
    product = await createListing(seller, { price: 100000 });
    const { orders } = await buyAndPay(t, buyer, [{ productId: product.id, quantity: 1 }]);
    return orders[0];
  };
  const shipped = async () => {
    const o = await paidOrder();
    await os().accept(seller.id, o.id);
    resiN += 1;
    await os().ship(seller.id, o.id, { trackingNumber: `JNE77700${resiN}${Date.now() % 100000}` });
    return o;
  };
  beforeEach(async () => {
    await resetDb();
    buyer = await createUser();
    seller = await createUser({ seller: true });
    admin = await createUser({ admin: true });
  });

  test('cancel request: only after acceptance; seller approves → refund, listing back on sale', async () => {
    order = await paidOrder();
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'CANCEL', reason: 'CHANGED_MIND', description: 'I do not need it any more.' }), /cancel the order directly/);
    await os().accept(seller.id, order.id);
    const c = await cases().open(buyer.id, order.id, { type: 'CANCEL', reason: 'CHANGED_MIND', description: 'I do not need it any more, sorry!' });
    assert.equal(c.status, 'OPEN');
    assert.equal(c.turn, 'SELLER');
    assert.ok(Math.abs(new Date(c.respondBy) - Date.now() - 24 * 3600_000) < 60_000);
    // Ship timer paused, and the seller cannot ship while the request is open.
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).shipDeadline, null);
    await assert.rejects(os().ship(seller.id, order.id, { trackingNumber: 'JNE123123123' }));
    // Only one open request per order.
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'CANCEL', reason: 'OTHER', description: 'Another request here.' }), /already has an open request/);

    const sellerView = await cases().get(seller, c.id);
    assert.deepEqual(sellerView.actions, ['MESSAGE', 'APPROVE', 'DECLINE']);
    const done = await cases().sellerDecide(seller.id, c.id, { decision: 'APPROVE' });
    assert.equal(done.status, 'RESOLVED');
    assert.equal(done.resolution, 'FULL_REFUND');
    const o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'CANCELLED');
    assert.equal(await balance(buyer.id, 'REFUND'), o.total);
    assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).status, 'ACTIVE');
    await assert.rejects(cases().sellerDecide(seller.id, c.id, { decision: 'APPROVE' }));
  });

  test('declined cancel escalates; admin rejects → order continues with a fresh ship deadline', async () => {
    order = await paidOrder();
    await os().accept(seller.id, order.id);
    const c = await cases().open(buyer.id, order.id, { type: 'CANCEL', reason: 'FOUND_CHEAPER', description: 'Found it cheaper somewhere else.' });
    await assert.rejects(cases().sellerDecide(seller.id, c.id, { decision: 'DECLINE', message: 'no' }), /at least 10/);
    const declined = await cases().sellerDecide(seller.id, c.id, { decision: 'DECLINE', message: 'Already packed and ready to ship today.' });
    assert.equal(declined.status, 'ESCALATED');
    assert.ok(t.realtime.events.some((e) => e.admins));
    await assert.rejects(cases().adminResolve(admin.id, c.id, { resolution: 'PARTIAL_REFUND', refundAmount: 1000, note: 'Not allowed for cancel' }), /full refund or reject/);
    const r = await cases().adminResolve(admin.id, c.id, { resolution: 'REJECTED', note: 'The seller is ready to ship.' });
    assert.equal(r.resolution, 'REJECTED');
    const o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'ACCEPTED');
    assert.ok(o.shipDeadline > new Date());
    assert.equal(o.shipRemindersSent, 0);
  });

  test('seller silence escalates the request automatically', async () => {
    order = await paidOrder();
    await os().accept(seller.id, order.id);
    const c = await cases().open(buyer.id, order.id, { type: 'CANCEL', reason: 'WRONG_ADDRESS', description: 'Typed the wrong street name.' });
    await prisma.case.update({ where: { id: c.id }, data: { respondBy: new Date(Date.now() - 1000), turnDeadline: new Date(Date.now() - 1000) } });
    assert.equal(await cases().runDeadlines(), 1);
    assert.equal((await prisma.case.findUnique({ where: { id: c.id } })).status, 'ESCALATED');
    // Running again does nothing new.
    assert.equal(await cases().runDeadlines(), 0);
  });

  test('return evidence rules and timing', async () => {
    order = await paidOrder();
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'Arrived with a big tear.', evidence: [VIDEO] }), /after the order ships/);
    await os().accept(seller.id, order.id);
    await os().ship(seller.id, order.id, { trackingNumber: 'JNE555444333' });
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'EMPTY_PARCEL', description: 'The box was completely empty.', evidence: [PHOTO] }), /unboxing video/);
    // Preloved: no returns for change of mind or "damaged" without a listing mismatch.
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'DAMAGED', description: 'Arrived with a big tear.', evidence: [VIDEO] }), /Choose a reason/);
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'CHANGED_MIND', description: 'I do not like it anymore.', evidence: [VIDEO] }), /Choose a reason/);
    // Photos alone are not enough: every "not as described" claim needs the unboxing video.
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'Arrived with a big tear.', evidence: [PHOTO] }), /unboxing video/);
    await assert.rejects(cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'Arrived with a big tear.', evidence: ['https://evil.example.com/x.mp4'] }), /Invalid attachment/);
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'EMPTY_PARCEL', description: 'The box was completely empty.', evidence: [VIDEO] });
    assert.equal(c.type, 'RETURN');
    // Auto-complete paused while the return is open.
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).autoCompleteAt, null);
    await assert.rejects(os().confirmReceived(buyer.id, order.id));
  });

  test('full return flow: accept → buyer ships back → seller confirms → refund + postage paid by seller', async () => {
    order = await shipped();
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'Colour is completely different from photos.', evidence: [VIDEO, PHOTO] });
    const sellerView = await cases().get(seller, c.id);
    // The listing as it was at purchase time travels with the case (the yardstick for the claim).
    const promised = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(sellerView.order.items[0].condition, promised.condition);
    assert.ok(Object.hasOwn(sellerView.order.items[0], 'flawNotes'));
    assert.deepEqual(sellerView.actions, ['MESSAGE', 'ACCEPT_RETURN', 'REFUND_NO_RETURN', 'REJECT']);
    // Return address hidden from the seller view until accepted (seller sees own address only after).
    const accepted = await cases().sellerDecide(seller.id, c.id, { decision: 'ACCEPT_RETURN' });
    assert.equal(accepted.status, 'AWAITING_RETURN');
    const buyerView = await cases().get(buyer, c.id);
    assert.ok(buyerView.returnAddress?.address);
    assert.ok(buyerView.actions.includes('SHIP_RETURN'));
    await assert.rejects(cases().shipReturn(buyer.id, c.id, { courier: 'JNE', trackingNumber: 'x', postage: 12000 }), /tracking number/);
    await cases().shipReturn(buyer.id, c.id, { courier: 'JNE', trackingNumber: 'ret123456', postage: 12000 });
    await assert.rejects(cases().shipReturn(buyer.id, c.id, { courier: 'JNE', trackingNumber: 'ret123456', postage: 12000 }), /not waiting/);
    const done = await cases().sellerReturnReceived(seller.id, c.id, { received: true });
    assert.equal(done.status, 'RESOLVED');
    const o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'REFUNDED');
    assert.equal(await balance(buyer.id, 'REFUND'), o.total + 12000);
    assert.equal(await balance(seller.id, 'EARNINGS'), -12000);
    // Returned item stays off sale until the seller relists it.
    const p = await prisma.product.findUnique({ where: { id: product.id } });
    assert.equal(p.stock, 1);
    assert.notEqual(p.status, 'ACTIVE');
  });

  test('refund without return', async () => {
    order = await shipped();
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'The zipper is broken off.', evidence: [VIDEO] });
    await cases().sellerDecide(seller.id, c.id, { decision: 'REFUND_NO_RETURN' });
    const o = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(o.status, 'REFUNDED');
    assert.equal(await balance(buyer.id, 'REFUND'), o.total);
    assert.equal(await balance(seller.id, 'EARNINGS'), 0);
  });

  test('turn-based chat with the admin as mediator, then partial refund', async () => {
    order = await shipped();
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'MISSING_PARTS', description: 'The belt is missing from the set.', evidence: [VIDEO] });
    // Buyer opened → seller's turn.
    await assert.rejects(cases().postMessage(buyer, c.id, { body: 'Hello?' }), /wait for the other side/);
    const s1 = await cases().postMessage(seller, c.id, { body: 'Call me on 0812-3456-7890 please' });
    assert.ok(!s1.messages.at(-1).body.includes('3456'), 'contact info masked');
    await assert.rejects(cases().postMessage(seller, c.id, { body: 'Again' }), /wait for the other side/);
    await cases().postMessage(buyer, c.id, { body: 'I would like a refund for the belt.' });
    // Rejecting = appeal: the seller must bring proof too.
    await assert.rejects(cases().sellerDecide(seller.id, c.id, { decision: 'REJECT', message: 'The belt was never part of the listing.' }), /Add your proof/);
    const appealed = await cases().sellerDecide(seller.id, c.id, { decision: 'REJECT', message: 'The belt was never part of the listing.', evidence: [PHOTO] });
    assert.equal(appealed.status, 'ESCALATED');
    assert.deepEqual(appealed.messages.find((m) => m.senderRole === 'SELLER' && m.attachments.length)?.attachments, [PHOTO]);
    // Admin can always post and can ask a specific party.
    await cases().postMessage({ ...admin, role: 'ADMIN' }, c.id, { body: 'Buyer, please send a photo of the listing.', askParty: 'BUYER' });
    let view = await cases().get(seller, c.id);
    assert.equal(view.turn, 'BUYER');
    assert.ok(!view.actions.includes('MESSAGE'));
    await cases().postMessage(buyer, c.id, { body: 'Here is the screenshot.', attachments: [PHOTO] });

    const o = await prisma.order.findUnique({ where: { id: order.id } });
    await assert.rejects(cases().adminResolve(admin.id, c.id, { resolution: 'PARTIAL_REFUND', refundAmount: o.sellerEarnings, note: 'Too much' }), /partial refund must be less/);
    await cases().adminResolve(admin.id, c.id, { resolution: 'PARTIAL_REFUND', refundAmount: 20000, note: 'Belt was shown in photo 3.' });
    const after = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(after.status, 'COMPLETED');
    assert.equal(await balance(buyer.id, 'REFUND'), 20000);
    assert.equal(await balance(seller.id, 'EARNINGS'), o.sellerEarnings - 20000);
    assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).soldCount, 1);
    await assert.rejects(cases().postMessage(buyer, c.id, { body: 'Thanks' }), /closed/);
  });

  test('admin can require a return; unshipped return closes and the order continues', async () => {
    order = await shipped();
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'COUNTERFEIT', description: 'Logo stitching looks fake.', evidence: [VIDEO] });
    await cases().sellerDecide(seller.id, c.id, { decision: 'REJECT', message: 'It is authentic, bought in store.', evidence: [PHOTO] });
    const r = await cases().adminResolve(admin.id, c.id, { resolution: 'REQUIRE_RETURN', note: 'Please send it back for inspection.' });
    assert.equal(r.status, 'AWAITING_RETURN');
    await prisma.case.update({ where: { id: c.id }, data: { returnShipBy: new Date(Date.now() - 1000) } });
    await cases().runDeadlines();
    const closed = await prisma.case.findUnique({ where: { id: c.id } });
    assert.equal(closed.status, 'CLOSED');
    assert.ok((await prisma.order.findUnique({ where: { id: order.id } })).autoCompleteAt > new Date());
  });

  test('seller silence after a return ships → automatic refund after 10 days', async () => {
    order = await shipped();
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'WRONG_ITEM', description: 'Got a different jacket entirely.', evidence: [VIDEO] });
    await cases().sellerDecide(seller.id, c.id, { decision: 'ACCEPT_RETURN' });
    await cases().shipReturn(buyer.id, c.id, { courier: 'J&T', trackingNumber: 'JT0099887766', postage: 0 });
    await prisma.case.update({ where: { id: c.id }, data: { returnShippedAt: new Date(Date.now() - 11 * 86400_000) } });
    await cases().runDeadlines();
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'REFUNDED');
    // Idempotent: a second run does not refund twice.
    await cases().runDeadlines();
    assert.equal(await balance(buyer.id, 'REFUND'), order.total);
  });

  test('buyer can withdraw; strangers cannot see the request', async () => {
    order = await shipped();
    const c = await cases().open(buyer.id, order.id, { type: 'RETURN', reason: 'NOT_AS_DESCRIBED', description: 'Small stain on the sleeve.', evidence: [VIDEO] });
    const stranger = await createUser();
    await assert.rejects(cases().get(stranger, c.id), /not yours/);
    const w = await cases().withdraw(buyer.id, c.id);
    assert.equal(w.status, 'CLOSED');
    assert.equal(w.resolution, 'WITHDRAWN');
    assert.ok((await prisma.order.findUnique({ where: { id: order.id } })).autoCompleteAt > new Date());
    await flush();
    const mine = await cases().listMine(seller.id);
    assert.equal(mine[0].role, 'SELLER');
  });
});
