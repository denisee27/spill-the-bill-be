import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validateNewOffer, validateCounter, allowedActions, applyRejection, isLocked, minimumOffer } from '../../src/core/domain/offer-rules.js';

describe('new offers', () => {
  test('max 70% off: minimum is 30% of the list price, rounded up', () => assert.equal(minimumOffer(99999), 30000));
  test('accepts an offer between 30% and the price', () => validateNewOffer({ amount: 30000, listPrice: 100000 }));
  test('rejects more than 70% off', () => assert.throws(() => validateNewOffer({ amount: 29999, listPrice: 100000 }), /more than 70% off/));
  test('rejects the full price', () => assert.throws(() => validateNewOffer({ amount: 100000, listPrice: 100000 }), /just buy it/));
  test('rejects fractions', () => assert.throws(() => validateNewOffer({ amount: 80000.5, listPrice: 100000 }), /whole/));
});

describe('counters', () => {
  const pendingSeller = { status: 'PENDING_SELLER', amount: 70000, counterCount: 0 };
  test('seller counter must be between buyer offer and list price', () => {
    validateCounter({ actor: 'SELLER', offer: pendingSeller, amount: 90000, listPrice: 100000 });
    assert.throws(() => validateCounter({ actor: 'SELLER', offer: pendingSeller, amount: 70000, listPrice: 100000 }), /between/);
    assert.throws(() => validateCounter({ actor: 'SELLER', offer: pendingSeller, amount: 100000, listPrice: 100000 }), /between/);
  });
  test('buyer counter must be between their last offer and the seller counter', () => {
    const pendingBuyer = { status: 'PENDING_BUYER', amount: 90000, counterCount: 1, lastBuyerAmount: 70000 };
    validateCounter({ actor: 'BUYER', offer: pendingBuyer, amount: 80000, listPrice: 100000 });
    assert.throws(() => validateCounter({ actor: 'BUYER', offer: pendingBuyer, amount: 65000, listPrice: 100000 }), /between/);
    assert.throws(() => validateCounter({ actor: 'BUYER', offer: pendingBuyer, amount: 90000, listPrice: 100000 }), /between/);
  });
  test('only the side whose turn it is can counter', () => {
    assert.throws(() => validateCounter({ actor: 'BUYER', offer: pendingSeller, amount: 80000, listPrice: 100000 }), /not your turn/);
  });
  test('max 3 counters', () => {
    assert.throws(() => validateCounter({ actor: 'SELLER', offer: { ...pendingSeller, counterCount: 3 }, amount: 90000, listPrice: 100000 }), /maximum of 3/);
    assert.deepEqual(allowedActions({ ...pendingSeller, counterCount: 3 }, 'SELLER'), ['ACCEPT', 'REJECT']);
  });
});

describe('actions by status', () => {
  test('seller on a fresh offer', () => assert.deepEqual(allowedActions({ status: 'PENDING_SELLER', counterCount: 0 }, 'SELLER'), ['ACCEPT', 'REJECT', 'COUNTER']));
  test('buyer waiting on seller can only end', () => assert.deepEqual(allowedActions({ status: 'PENDING_SELLER', counterCount: 0 }, 'BUYER'), ['END']));
  test('buyer on a counter', () => assert.deepEqual(allowedActions({ status: 'PENDING_BUYER', counterCount: 1 }, 'BUYER'), ['ACCEPT', 'COUNTER', 'END']));
  test('accepted deal can be cancelled by either side', () => {
    assert.deepEqual(allowedActions({ status: 'ACCEPTED', counterCount: 0 }, 'BUYER'), ['CANCEL']);
    assert.deepEqual(allowedActions({ status: 'ACCEPTED', counterCount: 0 }, 'SELLER'), ['CANCEL']);
  });
  test('closed offers are final', () => {
    for (const status of ['REJECTED', 'ENDED', 'EXPIRED', 'CANCELLED', 'COMPLETED']) {
      assert.deepEqual(allowedActions({ status, counterCount: 0 }, 'BUYER'), []);
      assert.deepEqual(allowedActions({ status, counterCount: 0 }, 'SELLER'), []);
    }
  });
});

describe('rejection limit', () => {
  test('third rejection locks for 24h and resets the counter', () => {
    const now = new Date('2026-12-16T00:00:00Z');
    let limit = null;
    limit = applyRejection(limit, now);
    assert.equal(limit.locked, false);
    limit = applyRejection(limit, now);
    assert.equal(limit.locked, false);
    limit = applyRejection(limit, now);
    assert.equal(limit.locked, true);
    assert.equal(limit.rejectCount, 0);
    assert.equal(limit.lockedUntil.toISOString(), '2026-12-17T00:00:00.000Z');
    assert.equal(isLocked(limit, new Date('2026-12-16T23:59:00Z')), true);
    assert.equal(isLocked(limit, new Date('2026-12-17T00:00:01Z')), false);
  });
});
