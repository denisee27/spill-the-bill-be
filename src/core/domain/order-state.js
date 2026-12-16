// Order lifecycle (docs/marketplace-plan.md §7).

export const ORDER_STATUS = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PAID: 'PAID',
  ACCEPTED: 'ACCEPTED',
  SHIPPED: 'SHIPPED',
  DELIVERED: 'DELIVERED',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
};

export const CANCEL_REASON = {
  UNPAID: 'UNPAID',
  BUYER_CANCELLED: 'BUYER_CANCELLED',
  SELLER_CANCELLED: 'SELLER_CANCELLED',
  SHIP_DEADLINE: 'SHIP_DEADLINE',
  CASE_APPROVED: 'CASE_APPROVED',
  ADMIN: 'ADMIN',
};

const TRANSITIONS = {
  PENDING_PAYMENT: ['PAID', 'CANCELLED'],
  PAID: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['SHIPPED', 'CANCELLED'],
  SHIPPED: ['DELIVERED', 'COMPLETED', 'REFUNDED'],
  DELIVERED: ['COMPLETED', 'REFUNDED'],
  COMPLETED: [],
  CANCELLED: [],
  REFUNDED: [],
};

export const canTransition = (from, to) => (TRANSITIONS[from] ?? []).includes(to);

/** Statuses in which money has been paid and still sits in escrow. */
export const ESCROW_STATUSES = ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED'];
/** Seller still has to ship. */
export const TO_SHIP_STATUSES = ['PAID', 'ACCEPTED'];
/** Parcel is on its way / arrived but the buyer has not confirmed. */
export const IN_TRANSIT_STATUSES = ['SHIPPED', 'DELIVERED'];

export const AUTO_COMPLETE_AFTER_DELIVERY_DAYS = 2;
export const AUTO_COMPLETE_EXTENSION_DAYS = 3;
export const AUTO_COMPLETE_AFTER_ETA_DAYS = 7;
export const SHIP_DEADLINE_BUSINESS_DAYS = 2;
export const REVIEW_WINDOW_DAYS = 30;

/** Human labels used in e-mails, notifications and the UI. */
export const ORDER_STATUS_LABEL = {
  PENDING_PAYMENT: 'Waiting for payment',
  PAID: 'Paid — waiting for seller',
  ACCEPTED: 'Seller is packing',
  SHIPPED: 'On the way',
  DELIVERED: 'Delivered',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  REFUNDED: 'Refunded',
};

export const CANCEL_REASON_LABEL = {
  UNPAID: 'Payment was not completed in time',
  BUYER_CANCELLED: 'Cancelled by the buyer',
  SELLER_CANCELLED: 'Cancelled by the seller',
  SHIP_DEADLINE: 'The seller did not ship in time',
  CASE_APPROVED: 'Cancellation request approved',
  ADMIN: 'Cancelled by Spill the Bill',
};
