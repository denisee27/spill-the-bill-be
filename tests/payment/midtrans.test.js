import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSnapPayload,
  computeSignature,
  isValidSignature,
  mapTransactionStatus,
  midtransKeyProblem,
  parseGrossAmount,
} from '../../src/infra/payment/midtrans.js';

const SERVER_KEY = 'SB-Mid-server-TESTKEY';
const BASE = { order_id: 'order-123', status_code: '200', gross_amount: '150000.00' };
// Computed independently: printf 'order-123200150000.00SB-Mid-server-TESTKEY' | shasum -a 512
const REFERENCE_SIGNATURE =
  'd2db63074c0bbb2cbc349be5a1e8f1b8ec13d40c1699aa9a2f5601d42c823085046b3072d4c7266cc62029fa48f8bbd22362e0da4d15270221075ee9a290b701';

describe('computeSignature', () => {
  test('matches the SHA512 reference vector', () => {
    assert.equal(computeSignature(BASE, SERVER_KEY), REFERENCE_SIGNATURE);
  });
});

describe('isValidSignature', () => {
  const valid = { ...BASE, signature_key: REFERENCE_SIGNATURE };

  test('accepts a correctly signed notification', () => {
    assert.equal(isValidSignature(valid, SERVER_KEY), true);
  });

  test('accepts uppercase hex', () => {
    assert.equal(isValidSignature({ ...valid, signature_key: REFERENCE_SIGNATURE.toUpperCase() }, SERVER_KEY), true);
  });

  test('rejects a tampered gross_amount', () => {
    assert.equal(isValidSignature({ ...valid, gross_amount: '1.00' }, SERVER_KEY), false);
  });

  test('rejects a tampered status_code', () => {
    assert.equal(isValidSignature({ ...valid, status_code: '201' }, SERVER_KEY), false);
  });

  test('rejects a tampered order_id', () => {
    assert.equal(isValidSignature({ ...valid, order_id: 'order-124' }, SERVER_KEY), false);
  });

  test('rejects a signature made with another server key', () => {
    assert.equal(isValidSignature(valid, 'SB-Mid-server-OTHER'), false);
  });

  test('rejects malformed signatures without throwing', () => {
    for (const signature_key of ['', 'abc', 'z'.repeat(128), REFERENCE_SIGNATURE.slice(0, 127), 123, null, undefined]) {
      assert.equal(isValidSignature({ ...BASE, signature_key }, SERVER_KEY), false, `signature_key=${signature_key}`);
    }
  });

  test('rejects when the server key is not configured', () => {
    assert.equal(isValidSignature(valid, ''), false);
  });

  test('rejects missing fields', () => {
    assert.equal(isValidSignature({ signature_key: REFERENCE_SIGNATURE }, SERVER_KEY), false);
    assert.equal(isValidSignature(undefined, SERVER_KEY), false);
  });
});

describe('mapTransactionStatus', () => {
  const cases = [
    [{ transaction_status: 'settlement' }, 'PAID'],
    [{ transaction_status: 'capture', fraud_status: 'accept' }, 'PAID'],
    [{ transaction_status: 'capture', fraud_status: 'challenge' }, 'PENDING'],
    [{ transaction_status: 'capture', fraud_status: 'deny' }, 'FAILED'],
    [{ transaction_status: 'pending' }, 'PENDING'],
    [{ transaction_status: 'deny' }, 'FAILED'],
    [{ transaction_status: 'failure' }, 'FAILED'],
    [{ transaction_status: 'cancel' }, 'CANCELLED'],
    [{ transaction_status: 'expire' }, 'EXPIRED'],
    [{ transaction_status: 'refund' }, 'REFUNDED'],
    [{ transaction_status: 'partial_refund' }, 'PARTIALLY_REFUNDED'],
    [{ transaction_status: 'something_new' }, null],
    [{}, null],
  ];
  for (const [input, expected] of cases) {
    test(`${JSON.stringify(input)} → ${expected}`, () => {
      assert.equal(mapTransactionStatus(input), expected);
    });
  }
});

describe('parseGrossAmount', () => {
  test('parses Midtrans decimal strings to integer rupiah', () => {
    assert.equal(parseGrossAmount('150000.00'), 150000);
    assert.equal(parseGrossAmount('99999.50'), 100000);
  });
});

describe('buildSnapPayload', () => {
  const order = {
    id: 'a1b2c3d4-0000-0000-0000-000000000000',
    total: 465000,
    shippingFee: 15000,
    discountAmount: 50000,
    voucherCode: 'HEMAT50',
    items: [
      { id: 'i1', productId: 'p1', variantId: null, productName: 'Laneige Water Sleeping Mask', variantName: null, price: 250000, quantity: 2 },
    ],
  };
  const build = (overrides = {}) =>
    buildSnapPayload({
      order,
      providerOrderId: 'a1b2c3d4-x',
      customer: { name: 'Sari', email: 'sari@example.com' },
      enabledPayments: ['other_qris'],
      expiryMinutes: 14.8,
      finishUrl: 'http://localhost:5173/orders/a1b2c3d4',
      ...overrides,
    });

  test('item lines (incl. shipping and negative discount) sum exactly to gross_amount', () => {
    const p = build();
    const sum = p.item_details.reduce((s, l) => s + l.price * l.quantity, 0);
    assert.equal(p.transaction_details.gross_amount, 465000);
    assert.equal(sum, 465000);
    assert.deepEqual(p.item_details.map((l) => l.id), ['p1', 'SHIPPING', 'DISCOUNT']);
    assert.equal(p.item_details.at(-1).price, -50000);
  });

  test('falls back to one summary line when rounding breaks the sum', () => {
    const p = build({
      order: { ...order, total: 30001.2, shippingFee: 0, discountAmount: 0, items: [{ ...order.items[0], price: 10000.4, quantity: 3 }] },
    });
    assert.equal(p.transaction_details.gross_amount, 30001);
    assert.deepEqual(p.item_details, [{ id: 'ORDER', price: 30001, quantity: 1, name: 'Order #A1B2C3D4' }]);
  });

  test('restricts payment methods and rounds expiry down (never past the order deadline)', () => {
    const p = build();
    assert.deepEqual(p.enabled_payments, ['other_qris']);
    assert.deepEqual(p.expiry, { unit: 'minute', duration: 14 });
    assert.equal(build({ expiryMinutes: 0.2 }).expiry.duration, 1);
  });

  test('truncates item names to the 50-char Midtrans limit', () => {
    const p = build({
      order: { ...order, shippingFee: 0, discountAmount: 0, total: 500000, items: [{ ...order.items[0], productName: 'X'.repeat(80) }] },
    });
    assert.ok(p.item_details[0].name.length <= 50);
  });

  test('only sends phone when available', () => {
    assert.equal(build().customer_details.phone, undefined);
    assert.equal(build({ customer: { name: 'Sari', email: 's@x.id', phone: '08123' } }).customer_details.phone, '08123');
  });
});

describe('midtransKeyProblem', () => {
  const ok = (serverKey, clientKey, isProduction) => midtransKeyProblem({ serverKey, clientKey, isProduction });

  test('accepts classic sandbox keys in sandbox mode', () => {
    assert.equal(ok('SB-Mid-server-a', 'SB-Mid-client-b', false), null);
  });
  test('accepts newer sandbox keys without the SB- prefix', () => {
    assert.equal(ok('SB-Mid-server-a', 'Mid-client-b', false), null);
    assert.equal(ok('Mid-server-a', 'Mid-client-b', false), null);
  });
  test('accepts production keys in production mode', () => {
    assert.equal(ok('Mid-server-a', 'Mid-client-b', true), null);
  });
  test('refuses sandbox keys in production mode', () => {
    assert.match(ok('SB-Mid-server-a', 'Mid-client-b', true), /sandbox keys/);
    assert.match(ok('Mid-server-a', 'SB-Mid-client-b', true), /sandbox keys/);
  });
  test('refuses missing or swapped keys', () => {
    assert.equal(ok('', '', false), 'keys not set');
    assert.match(ok('Mid-server-a', '', false), /both/);
    assert.match(ok('Mid-client-b', 'Mid-server-a', false), /MIDTRANS_SERVER_KEY/);
    assert.match(ok('Mid-server-a', 'Mid-server-a', false), /MIDTRANS_CLIENT_KEY/);
  });
});
