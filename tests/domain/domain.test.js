import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { calcCommission, packageTotals, effectiveUnitPrice, withdrawalBreakdown, formatRupiah } from '../../src/core/domain/money.js';
import { chargeableWeightGrams, volumetricGrams, isPackageFreeShipping, parseEtdMaxDays } from '../../src/core/domain/shipping.js';
import { addBusinessDays, isBusinessDay } from '../../src/core/domain/time.js';
import { findContactInfo, maskContactInfo } from '../../src/core/domain/contact-filter.js';
import { usernameBase, usernameCandidates } from '../../src/core/domain/username.js';
import { canTransition } from '../../src/core/domain/order-state.js';

describe('money', () => {
  test('commission is a rounded percentage of the item subtotal', () => {
    assert.equal(calcCommission(150000, 5), 7500);
    assert.equal(calcCommission(33333, 5), 1667);
    assert.equal(calcCommission(100000, 0), 0);
  });

  test('package totals: buyer pays shipping, seller earns items + shipping − commission', () => {
    const t = packageTotals({ items: [{ unitPrice: 100000, quantity: 1 }, { unitPrice: 50000, quantity: 2 }], shippingCost: 18000, freeShipping: false, commissionPercent: 5 });
    assert.deepEqual(t, { itemsSubtotal: 200000, shippingFee: 18000, shippingCost: 18000, total: 218000, commissionAmount: 10000, sellerEarnings: 208000 });
  });

  test('free shipping: buyer pays no shipping, seller earns items − commission', () => {
    const t = packageTotals({ items: [{ unitPrice: 100000, quantity: 1 }], shippingCost: 18000, freeShipping: true, commissionPercent: 5 });
    assert.equal(t.shippingFee, 0);
    assert.equal(t.total, 100000);
    assert.equal(t.sellerEarnings, 95000);
  });

  test('deal price never exceeds the current list price', () => {
    assert.equal(effectiveUnitPrice(100000, 80000), 80000);
    assert.equal(effectiveUnitPrice(70000, 80000), 70000);
    assert.equal(effectiveUnitPrice(100000, null), 100000);
  });

  test('withdrawal fee/minimum only apply to earnings', () => {
    const settings = { withdrawalFee: 5000, minWithdrawal: 50000 };
    assert.deepEqual(withdrawalBreakdown({ amount: 60000, bucket: 'EARNINGS', settings }), { amount: 60000, fee: 5000, netAmount: 55000, minimum: 50000 });
    assert.deepEqual(withdrawalBreakdown({ amount: 1000, bucket: 'REFUND', settings }), { amount: 1000, fee: 0, netAmount: 1000, minimum: 1 });
  });

  test('formatRupiah', () => assert.equal(formatRupiah(150000), 'Rp150.000'));
});

describe('shipping maths', () => {
  test('volumetric weight uses L×W×H/6000', () => {
    assert.equal(volumetricGrams({ lengthCm: 30, widthCm: 20, heightCm: 10 }), 1000);
  });

  test('chargeable weight: 300 g tolerance, whole kg, min 1 kg', () => {
    const small = { lengthCm: 10, widthCm: 10, heightCm: 5 };
    assert.equal(chargeableWeightGrams([{ ...small, weightGrams: 200 }]), 1000);
    assert.equal(chargeableWeightGrams([{ ...small, weightGrams: 1300 }]), 1000);
    assert.equal(chargeableWeightGrams([{ ...small, weightGrams: 1301 }]), 2000);
    assert.equal(chargeableWeightGrams([{ ...small, weightGrams: 600, quantity: 3 }]), 2000);
  });

  test('chargeable weight takes the bulkier of actual and volumetric', () => {
    // 40×30×20 = 4 kg volumetric, actual 500 g
    assert.equal(chargeableWeightGrams([{ lengthCm: 40, widthCm: 30, heightCm: 20, weightGrams: 500 }]), 4000);
  });

  test('a package is free only if every item is', () => {
    assert.equal(isPackageFreeShipping([{ freeShipping: true }, { freeShipping: true }]), true);
    assert.equal(isPackageFreeShipping([{ freeShipping: true }, { freeShipping: false }]), false);
    assert.equal(isPackageFreeShipping([]), false);
  });

  test('ETD parsing', () => {
    assert.equal(parseEtdMaxDays('2-3'), 3);
    assert.equal(parseEtdMaxDays('1 day'), 1);
    assert.equal(parseEtdMaxDays(''), 3);
  });
});

describe('business days (WIB)', () => {
  // 2026-12-18 is a Friday. 10:00 WIB = 03:00Z.
  const fri = new Date('2026-12-18T03:00:00Z');
  test('weekend is skipped', () => {
    assert.equal(addBusinessDays(fri, 2).toISOString(), '2026-12-22T03:00:00.000Z'); // Tuesday
  });
  test('holidays are skipped', () => {
    assert.equal(addBusinessDays(fri, 2, ['2026-12-21']).toISOString(), '2026-12-23T03:00:00.000Z');
  });
  test('late Friday night WIB is still Friday', () => {
    const friNight = new Date('2026-12-18T16:30:00Z'); // 23:30 WIB Friday
    assert.equal(isBusinessDay(friNight), true);
    const satEarly = new Date('2026-12-18T17:30:00Z'); // 00:30 WIB Saturday
    assert.equal(isBusinessDay(satEarly), false);
  });
});

describe('contact filter', () => {
  for (const text of ['call me 0812-3456-7890', 'wa +62 812 3456 7890', 'mail me at a.b@gmail.com', 'see https://x.co/a', 'dm @sari.preloved', 'chat via whatsapp ya', 'cek tokoku.com']) {
    test(`blocks: ${text}`, () => assert.ok(findContactInfo(text)));
  }
  for (const text of ['Size M, worn twice, 100% cotton', 'Chest 52 cm, length 70 cm', 'Bought in 2023 for Rp 1.250.000', 'Model 2024 with 128GB']) {
    test(`allows: ${text}`, () => assert.equal(findContactInfo(text), null));
  }
  test('masking keeps the rest of the message', () => {
    assert.equal(maskContactInfo('my number 081234567890 thanks'), 'my number ••• thanks');
  });
});

describe('username', () => {
  test('base from a name', () => assert.equal(usernameBase('Sari Dewi!'), 'saridewi'));
  test('short names are padded', () => assert.equal(usernameBase('Al'), 'useral'));
  test('candidates are unique-ish and valid', () => {
    for (const c of usernameCandidates('admin')) assert.match(c, /^[a-z0-9_]{3,20}$/);
    assert.ok(!usernameCandidates('admin').includes('admin'));
  });
});

describe('order transitions', () => {
  test('allowed', () => {
    assert.ok(canTransition('PAID', 'ACCEPTED'));
    assert.ok(canTransition('SHIPPED', 'COMPLETED'));
  });
  test('forbidden', () => {
    assert.ok(!canTransition('COMPLETED', 'REFUNDED'));
    assert.ok(!canTransition('PENDING_PAYMENT', 'SHIPPED'));
    assert.ok(!canTransition('SHIPPED', 'CANCELLED'));
  });
});

describe('normalizeCityName (RajaOngkir city matching)', () => {
  test('strips administrative prefixes from wilayah names', async () => {
    const { normalizeCityName } = await import('../../src/core/domain/shipping.js');
    assert.equal(normalizeCityName('Kota Bandung'), 'Bandung');
    assert.equal(normalizeCityName('KAB. BANDUNG BARAT'), 'BANDUNG BARAT');
    assert.equal(normalizeCityName('Kota Adm. Jakarta Selatan'), 'Jakarta Selatan');
    assert.equal(normalizeCityName('Kabupaten Sleman'), 'Sleman');
    assert.equal(normalizeCityName('Kab Gianyar'), 'Gianyar');
    assert.equal(normalizeCityName('  Jakarta   Selatan '), 'Jakarta Selatan');
  });
  test('leaves names that merely start with "Kota" intact', async () => {
    const { normalizeCityName } = await import('../../src/core/domain/shipping.js');
    assert.equal(normalizeCityName('Kab. Kotabaru'), 'Kotabaru');
    assert.equal(normalizeCityName('Kotamobagu'), 'Kotamobagu');
    assert.equal(normalizeCityName(null), '');
  });
});

describe('parcelOptions (courier choices shown at checkout)', () => {
  test('drops freight services and sorts cheapest first', async () => {
    const { parcelOptions } = await import('../../src/core/domain/shipping.js');
    const out = parcelOptions([
      { code: 'jne', service: 'JTR', description: 'JNE Trucking', cost: 45000 },
      { code: 'jne', service: 'JTR>200', description: 'JNE Trucking', cost: 800000 },
      { code: 'jne', service: 'YES', description: 'Yakin Esok Sampai', cost: 24000 },
      { code: 'jne', service: 'REG', description: 'Layanan Reguler', cost: 12000 },
      { code: 'sicepat', service: 'GOKIL', description: 'Cargo (Min 10kg)', cost: 30000 },
      { code: 'jnt', service: 'EZ', description: 'Regular', cost: 11000 },
    ]);
    assert.deepEqual(out.map((o) => o.service), ['EZ', 'REG', 'YES']);
  });
});
