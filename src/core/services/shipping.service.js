import axios from 'axios';
import { config } from '../../config/index.js';
import { normalizeCityName, parcelOptions } from '../domain/shipping.js';

// RajaOngkir API V2 — base URL moved to rajaongkir.komerce.id
const BASE_URL = 'https://rajaongkir.komerce.id/api/v1';

const rajaongkir = axios.create({
  baseURL: BASE_URL,
  headers: { key: config.RAJAONGKIR_API_KEY },
  timeout: 10_000,
});

const isRetryable = (err) =>
  err.code === 'ECONNABORTED' || // timeout
  err.code === 'ECONNRESET' ||
  err.code === 'ENOTFOUND' ||
  !err.response; // no response = network error

const withRetry = async (fn, maxRetries = 2, delayMs = 1000) => {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
};

const COST_TTL_MS = 12 * 60 * 60 * 1000; // rates rarely change within a day
const DEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const makeShippingService = ({ prisma, logger } = {}) => {
  const cached = async (key, ttlMs, fn) => {
    if (!prisma) return fn();
    const hit = await prisma.apiCache.findUnique({ where: { key } }).catch(() => null);
    if (hit && hit.expiresAt > new Date()) return hit.value;
    const value = await fn();
    await prisma.apiCache
      .upsert({ where: { key }, update: { value, expiresAt: new Date(Date.now() + ttlMs) }, create: { key, value, expiresAt: new Date(Date.now() + ttlMs) } })
      .catch(() => {});
    return value;
  };

  /**
   * Search subdistrict by city/area name.
   * Returns array of { id, label, province_name, city_name, district_name, subdistrict_name, zip_code }
   */
  const searchDestination = async (query, limit = 10) => {
    const res = await withRetry(() =>
      rajaongkir.get('/destination/domestic-destination', {
        params: { search: query, limit },
      })
    );
    return res.data?.data ?? [];
  };

  /**
   * Resolve a city name string to a subdistrict ID.
   * Tries to match city_name first, then broader label match.
   */
  const resolveSubdistrictId = async (cityName) => {
    const q = normalizeCityName(cityName) || String(cityName).trim();
    // v2: v1 keys were cached from un-normalised searches and may point at the wrong city.
    return cached(`dest:v2:${q.toLowerCase()}`, DEST_TTL_MS, () => resolveSubdistrictIdUncached(q));
  };

  const resolveSubdistrictIdUncached = async (q) => {
    const results = await searchDestination(q, 20);
    if (!results.length) throw new Error(`Destination not found: ${q}`);

    // Prefer a result whose city_name matches the (prefix-free) query
    const byCity = results.find((r) => normalizeCityName(r.city_name).toLowerCase() === q.toLowerCase());
    // Fallback to first result
    return (byCity ?? results[0]).id;
  };

  /**
   * Calculate domestic shipping cost.
   * V2 API uses form-data (URLSearchParams), not JSON.
   * Supports multiple couriers via colon separator: "jne:jnt:tiki:sicepat"
   *
   * Returns flat array: [{ name, code, service, description, cost, etd }]
   */
  const getCost = async ({
    originSubdistrictId,
    destinationSubdistrictId,
    weight,
    couriers = config.SHIPPING_COURIERS,
  }) => {
    const form = new URLSearchParams();
    form.append('origin', String(originSubdistrictId));
    form.append('destination', String(destinationSubdistrictId));
    form.append('weight', String(Math.max(Number(weight) || 1000, 1)));
    form.append('courier', couriers);

    const res = await withRetry(() =>
      rajaongkir.post('/calculate/domestic-cost', form, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })
    );

    return res.data?.data ?? [];
  };

  /**
   * Resolve city names to subdistrict IDs then calculate cost.
   * This is the main entry point called by the shipping router.
   */
  const getCostByCityName = async ({ originCity, destinationCity, weight, couriers }) => {
    const [originId, destinationId] = await Promise.all([
      resolveSubdistrictId(originCity),
      resolveSubdistrictId(destinationCity),
    ]);
    return getCost({
      originSubdistrictId: originId,
      destinationSubdistrictId: destinationId,
      weight,
      couriers,
    });
  };

  /**
   * Courier options for one parcel, cached. Returns
   * [{ code, name, service, description, cost, etd }] with cost > 0.
   */
  const quote = async ({ originCity, destinationCity, weightGrams, couriers }) => {
    const list = [...new Set(couriers)].sort();
    if (!list.length) return [];
    const key = `cost:v2:${normalizeCityName(originCity).toLowerCase()}|${normalizeCityName(destinationCity).toLowerCase()}|${weightGrams}|${list.join(':')}`;
    const rows = await cached(key, COST_TTL_MS, () => getCostByCityName({ originCity, destinationCity, weight: weightGrams, couriers: list.join(':') }));
    return parcelOptions(
      (rows ?? [])
        .filter((r) => Number(r.cost) > 0 && list.includes(String(r.code).toLowerCase()))
        .map((r) => ({ code: String(r.code).toLowerCase(), name: r.name, service: r.service, description: r.description, cost: Math.round(Number(r.cost)), etd: r.etd ?? '' }))
    );
  };

  /**
   * Waybill tracking. Returns { delivered, status, deliveredAt, history } or
   * null when the courier has no data yet. Uses one API hit — callers batch it.
   */
  const track = async ({ courier, awb }) => {
    const res = await withRetry(() => rajaongkir.post('/track/waybill', null, { params: { awb, courier } }), 1);
    const d = res.data?.data;
    if (!d) return null;
    const status = d.delivery_status?.status ?? d.summary?.status ?? null;
    const delivered = d.delivered === true || /DELIVERED/i.test(String(status ?? ''));
    let deliveredAt = null;
    if (delivered && d.delivery_status?.pod_date) {
      const t = new Date(`${d.delivery_status.pod_date}T${(d.delivery_status.pod_time || '00:00').slice(0, 5)}:00+07:00`);
      deliveredAt = Number.isNaN(t.getTime()) ? null : t;
    }
    const history = (d.manifest ?? []).slice(0, 30).map((m) => ({
      at: m.manifest_date ? `${m.manifest_date} ${m.manifest_time ?? ''}`.trim() : null,
      description: m.manifest_description ?? '',
      city: m.city_name ?? '',
    }));
    return { delivered, status, deliveredAt, history, receiver: d.delivery_status?.pod_receiver ?? null };
  };

  return { getCost, getCostByCityName, searchDestination, resolveSubdistrictId, quote, track };
};
