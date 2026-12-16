import { createHash, timingSafeEqual } from 'node:crypto';

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers (no I/O) — unit tested in tests/payment/midtrans.test.js
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sanity-check the key pair; returns a reason string, or null when usable.
 * "SB-Mid-…" keys are always sandbox, but newer sandbox accounts also issue
 * "Mid-…" keys, so the plain prefix says nothing about the environment. We only
 * refuse what is certainly wrong: missing/swapped keys, or sandbox keys in production.
 */
export const midtransKeyProblem = ({ serverKey, clientKey, isProduction }) => {
  if (!serverKey && !clientKey) return 'keys not set';
  if (!serverKey || !clientKey) return 'both MIDTRANS_SERVER_KEY and MIDTRANS_CLIENT_KEY are required';
  if (!/^(SB-)?Mid-server-/.test(serverKey)) return 'MIDTRANS_SERVER_KEY must start with "Mid-server-" or "SB-Mid-server-"';
  if (!/^(SB-)?Mid-client-/.test(clientKey)) return 'MIDTRANS_CLIENT_KEY must start with "Mid-client-" or "SB-Mid-client-"';
  if (isProduction && (serverKey.startsWith('SB-') || clientKey.startsWith('SB-'))) {
    return 'sandbox keys ("SB-…") cannot be used with MIDTRANS_IS_PRODUCTION=true';
  }
  return null;
};

/** SHA512(order_id + status_code + gross_amount + serverKey), as documented by Midtrans. */
export const computeSignature = ({ order_id, status_code, gross_amount }, serverKey) =>
  createHash('sha512').update(`${order_id}${status_code}${gross_amount}${serverKey}`).digest('hex');

/** Constant-time comparison of the notification's signature_key against the expected one. */
export const isValidSignature = (notification, serverKey) => {
  const { order_id, status_code, gross_amount, signature_key } = notification ?? {};
  if (!serverKey || !order_id || !status_code || !gross_amount || typeof signature_key !== 'string') return false;
  if (!/^[0-9a-f]{128}$/i.test(signature_key)) return false;
  const expected = Buffer.from(computeSignature({ order_id, status_code, gross_amount }, serverKey), 'hex');
  const received = Buffer.from(signature_key.toLowerCase(), 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
};

export const PAYMENT_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PAID: 'PAID',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
});

/**
 * Map Midtrans transaction_status (+ fraud_status for card captures) to our status.
 * https://docs.midtrans.com/docs/https-notification-webhooks#status-definition
 */
export const mapTransactionStatus = ({ transaction_status, fraud_status } = {}) => {
  switch (transaction_status) {
    case 'settlement':
      return PAYMENT_STATUS.PAID;
    case 'capture':
      if (fraud_status === 'accept' || fraud_status === undefined) return PAYMENT_STATUS.PAID;
      if (fraud_status === 'challenge') return PAYMENT_STATUS.PENDING;
      return PAYMENT_STATUS.FAILED;
    case 'pending':
    case 'authorize':
      return PAYMENT_STATUS.PENDING;
    case 'deny':
    case 'failure':
      return PAYMENT_STATUS.FAILED;
    case 'cancel':
      return PAYMENT_STATUS.CANCELLED;
    case 'expire':
      return PAYMENT_STATUS.EXPIRED;
    case 'refund':
      return PAYMENT_STATUS.REFUNDED;
    case 'partial_refund':
      return PAYMENT_STATUS.PARTIALLY_REFUNDED;
    default:
      return null;
  }
};

/** Parse Midtrans gross_amount ("150000.00") to integer rupiah. */
export const parseGrossAmount = (value) => Math.round(Number.parseFloat(value));

const truncate = (s, max) => {
  const str = String(s ?? '').trim();
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
};

/**
 * Build the Snap transaction payload. Item lines must sum exactly to gross_amount,
 * otherwise Midtrans rejects the request — when rounding breaks that, fall back to a
 * single summary line so payment never fails because of cents.
 */
export const buildSnapPayload = ({ order, providerOrderId, customer, enabledPayments, expiryMinutes, finishUrl }) => {
  const grossAmount = Math.round(order.total);
  const shortId = order.id.slice(0, 8).toUpperCase();

  const lines = (order.items ?? []).map((item) => ({
    id: truncate(item.variantId || item.productId || item.id, 50),
    price: Math.round(item.price),
    quantity: item.quantity,
    name: truncate(item.variantName ? `${item.productName} - ${item.variantName}` : item.productName, 50),
  }));
  if (order.shippingFee > 0) {
    lines.push({ id: 'SHIPPING', price: Math.round(order.shippingFee), quantity: 1, name: 'Shipping' });
  }
  if (order.discountAmount > 0) {
    lines.push({
      id: 'DISCOUNT',
      price: -Math.round(order.discountAmount),
      quantity: 1,
      name: truncate(order.voucherCode ? `Discount (${order.voucherCode})` : 'Discount', 50),
    });
  }

  const lineTotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
  const itemDetails =
    lines.length > 0 && lineTotal === grossAmount
      ? lines
      : [{ id: 'ORDER', price: grossAmount, quantity: 1, name: `Order #${shortId}` }];

  const customerDetails = {
    first_name: truncate(customer?.name || 'Customer', 255),
    email: customer?.email,
  };
  if (customer?.phone) customerDetails.phone = truncate(customer.phone, 19);

  return {
    transaction_details: { order_id: providerOrderId, gross_amount: grossAmount },
    item_details: itemDetails,
    customer_details: customerDetails,
    enabled_payments: enabledPayments,
    expiry: { unit: 'minute', duration: Math.max(1, Math.floor(expiryMinutes)) },
    callbacks: finishUrl ? { finish: finishUrl } : undefined,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// HTTP client
// ─────────────────────────────────────────────────────────────────────────────

export class MidtransApiError extends Error {
  constructor(message, { httpStatus, statusCode, body } = {}) {
    super(message);
    this.name = 'MidtransApiError';
    this.httpStatus = httpStatus;
    this.statusCode = statusCode;
    this.body = body;
  }
}

export const makeMidtransClient = ({ serverKey, clientKey, isProduction, fetchImpl = fetch, timeoutMs = 15_000 }) => {
  const snapBase = isProduction ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com';
  const apiBase = isProduction ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
  const authorization = `Basic ${Buffer.from(`${serverKey}:`).toString('base64')}`;

  const request = async (url, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: authorization,
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // non-JSON body — handled below
    }
    return { httpStatus: res.status, json };
  };

  /** POST /snap/v1/transactions → { token, redirect_url } */
  const createSnapTransaction = async (payload, { notificationUrl } = {}) => {
    const headers = notificationUrl ? { 'X-Override-Notification': notificationUrl } : {};
    const { httpStatus, json } = await request(`${snapBase}/snap/v1/transactions`, { method: 'POST', body: payload, headers });
    if (httpStatus !== 201 || !json?.token) {
      const detail = Array.isArray(json?.error_messages) ? json.error_messages.join('; ') : `HTTP ${httpStatus}`;
      throw new MidtransApiError(`Snap transaction failed: ${detail}`, { httpStatus, body: json });
    }
    return { token: json.token, redirectUrl: json.redirect_url };
  };

  /**
   * GET /v2/{order_id}/status. Returns null when Midtrans has no transaction yet
   * (Snap token created but the customer has not picked a payment method).
   */
  const getStatus = async (orderId) => {
    const { httpStatus, json } = await request(`${apiBase}/v2/${encodeURIComponent(orderId)}/status`);
    if (json?.status_code === '404') return null;
    if (httpStatus >= 400 || !json?.transaction_status) {
      throw new MidtransApiError(`Status check failed: ${json?.status_message ?? `HTTP ${httpStatus}`}`, {
        httpStatus,
        statusCode: json?.status_code,
        body: json,
      });
    }
    return json;
  };

  /** POST /v2/{order_id}/expire — closes a pending transaction so it can no longer be paid. */
  const expire = async (orderId) => {
    const { httpStatus, json } = await request(`${apiBase}/v2/${encodeURIComponent(orderId)}/expire`, { method: 'POST' });
    if (json?.status_code === '404') return null;
    if (httpStatus >= 400 || !json?.transaction_status) {
      throw new MidtransApiError(`Expire failed: ${json?.status_message ?? `HTTP ${httpStatus}`}`, {
        httpStatus,
        statusCode: json?.status_code,
        body: json,
      });
    }
    return json;
  };

  return {
    createSnapTransaction,
    getStatus,
    expire,
    clientKey,
    snapJsUrl: `${snapBase}/snap/snap.js`,
    isProduction,
  };
};
