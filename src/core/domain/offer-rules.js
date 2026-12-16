// Negotiation rules (docs/marketplace-plan.md §5). Pure — no I/O.

// Buyers may ask for any price up to 70% off the listed price (so never below 30% of it).
export const OFFER_MAX_DISCOUNT_PERCENT = 70;
export const OFFER_MIN_RATIO = (100 - OFFER_MAX_DISCOUNT_PERCENT) / 100;
export const OFFER_TTL_DAYS = 7;
export const MAX_COUNTERS = 3;
export const REJECT_LIMIT = 3;
export const REJECT_LOCK_HOURS = 24;

export const ACTIVE_OFFER_STATUSES = ['PENDING_SELLER', 'PENDING_BUYER', 'ACCEPTED'];
export const PENDING_OFFER_STATUSES = ['PENDING_SELLER', 'PENDING_BUYER'];

export class OfferRuleError extends Error {
  constructor(message, code = 'OFFER_RULE') {
    super(message);
    this.code = code;
  }
}

export const minimumOffer = (listPrice) => Math.ceil(listPrice * OFFER_MIN_RATIO);

/** A new offer must be a whole Rupiah amount, at most 70% off the list price and below it. */
export const validateNewOffer = ({ amount, listPrice }) => {
  if (!Number.isInteger(amount) || amount <= 0) throw new OfferRuleError('Enter a whole Rupiah amount.');
  const min = minimumOffer(listPrice);
  if (amount < min) {
    throw new OfferRuleError(`That's more than ${OFFER_MAX_DISCOUNT_PERCENT}% off. The lowest price you can propose is Rp${min.toLocaleString('id-ID')}.`);
  }
  if (amount >= listPrice) throw new OfferRuleError('That is the full price — just buy it instead.');
};

/**
 * A counter must sit strictly between what the other side last said and the
 * list price, so a negotiation always converges. Seller counters go down from
 * the list price; buyer counters go up from their last offer.
 *   seller counter: lastBuyerAmount < amount < listPrice
 *   buyer counter:  lastBuyerAmount < amount < sellerCounter
 */
export const validateCounter = ({ actor, offer, amount, listPrice }) => {
  if (!Number.isInteger(amount) || amount <= 0) throw new OfferRuleError('Enter a whole Rupiah amount.');
  if (offer.counterCount >= MAX_COUNTERS) {
    throw new OfferRuleError('This negotiation has reached the maximum of 3 counter prices. Accept or decline instead.', 'MAX_COUNTERS');
  }
  if (actor === 'SELLER') {
    if (offer.status !== 'PENDING_SELLER') throw new OfferRuleError('It is not your turn to respond.', 'NOT_YOUR_TURN');
    if (!(amount > offer.amount && amount < listPrice)) {
      throw new OfferRuleError(
        `Your counter must be between the buyer's price (Rp${offer.amount.toLocaleString('id-ID')}) and your price (Rp${listPrice.toLocaleString('id-ID')}).`
      );
    }
    return;
  }
  if (offer.status !== 'PENDING_BUYER') throw new OfferRuleError('It is not your turn to respond.', 'NOT_YOUR_TURN');
  const floor = offer.lastBuyerAmount ?? 0;
  if (!(amount > floor && amount < offer.amount)) {
    throw new OfferRuleError(
      `Your counter must be between your last price (Rp${floor.toLocaleString('id-ID')}) and the seller's counter (Rp${offer.amount.toLocaleString('id-ID')}).`
    );
  }
};

/** Which side may act on an offer in its current status. */
export const allowedActions = (offer, actor) => {
  if (actor === 'SELLER') {
    if (offer.status === 'PENDING_SELLER') {
      return offer.counterCount < MAX_COUNTERS ? ['ACCEPT', 'REJECT', 'COUNTER'] : ['ACCEPT', 'REJECT'];
    }
    if (offer.status === 'ACCEPTED') return ['CANCEL'];
    return [];
  }
  if (offer.status === 'PENDING_BUYER') {
    return offer.counterCount < MAX_COUNTERS ? ['ACCEPT', 'COUNTER', 'END'] : ['ACCEPT', 'END'];
  }
  if (offer.status === 'PENDING_SELLER') return ['END'];
  if (offer.status === 'ACCEPTED') return ['CANCEL'];
  return [];
};

export const assertAllowed = (offer, actor, action) => {
  if (!allowedActions(offer, actor).includes(action)) {
    throw new OfferRuleError('This negotiation can no longer be changed that way.', 'NOT_ALLOWED');
  }
};

/** Rejection counter update: the 3rd rejection locks the buyer out of this listing for 24h. */
export const applyRejection = (limit, now = new Date()) => {
  const count = (limit?.rejectCount ?? 0) + 1;
  if (count >= REJECT_LIMIT) {
    return { rejectCount: 0, lockedUntil: new Date(now.getTime() + REJECT_LOCK_HOURS * 3600_000), locked: true };
  }
  return { rejectCount: count, lockedUntil: limit?.lockedUntil ?? null, locked: false };
};

export const isLocked = (limit, now = new Date()) => !!limit?.lockedUntil && new Date(limit.lockedUntil) > now;
