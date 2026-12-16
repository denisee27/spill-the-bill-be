// Money is integer Rupiah everywhere in the marketplace.

export const formatRupiah = (n) => `Rp${Math.round(Number(n) || 0).toLocaleString('id-ID')}`;

/** Commission is charged on the item subtotal only — shipping always goes to the seller. */
export const calcCommission = (itemsSubtotal, ratePercent) =>
  Math.round((Math.max(0, itemsSubtotal) * Math.max(0, ratePercent)) / 100);

/**
 * Totals for one seller package.
 * shippingFee is what the buyer pays (0 when the package ships free);
 * the seller earns items + shippingFee − commission when the order completes.
 */
export const packageTotals = ({ items, shippingCost, freeShipping, commissionPercent }) => {
  const itemsSubtotal = items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
  const shippingFee = freeShipping ? 0 : shippingCost;
  const commissionAmount = calcCommission(itemsSubtotal, commissionPercent);
  return {
    itemsSubtotal,
    shippingFee,
    shippingCost,
    total: itemsSubtotal + shippingFee,
    commissionAmount,
    sellerEarnings: itemsSubtotal + shippingFee - commissionAmount,
  };
};

/** Price a buyer pays for a listing: an accepted deal never costs more than the current list price. */
export const effectiveUnitPrice = (listPrice, dealAmount) =>
  dealAmount != null && dealAmount > 0 ? Math.min(listPrice, dealAmount) : listPrice;

export const withdrawalBreakdown = ({ amount, bucket, settings }) => {
  const fee = bucket === 'EARNINGS' ? settings.withdrawalFee : 0;
  const minimum = bucket === 'EARNINGS' ? settings.minWithdrawal : 1;
  return { amount, fee, netAmount: amount - fee, minimum };
};
