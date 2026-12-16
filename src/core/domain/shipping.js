// Parcel maths for courier quotes (docs/marketplace-plan.md §6).

export const PACKAGE_PRESETS = {
  SMALL: { lengthCm: 20, widthCm: 15, heightCm: 5 },
  MEDIUM: { lengthCm: 30, widthCm: 20, heightCm: 10 },
  LARGE: { lengthCm: 40, widthCm: 30, heightCm: 20 },
};

const VOLUMETRIC_DIVISOR = 6000; // cm³ per kg used by Indonesian couriers
const TOLERANCE_GRAMS = 300; // couriers round up only above x.3 kg

export const volumetricGrams = ({ lengthCm, widthCm, heightCm }) =>
  Math.ceil(((lengthCm * widthCm * heightCm) / VOLUMETRIC_DIVISOR) * 1000);

/**
 * Chargeable weight in grams for a package, rounded the way couriers bill it:
 * max(actual, volumetric) per package, whole kilograms, the first 300 g over a
 * kilogram are free, minimum 1 kg.
 */
export const chargeableWeightGrams = (items) => {
  let actual = 0;
  let volumetric = 0;
  for (const item of items) {
    const qty = item.quantity ?? 1;
    actual += item.weightGrams * qty;
    volumetric += volumetricGrams(item) * qty;
  }
  const raw = Math.max(actual, volumetric, 1);
  const wholeKg = Math.floor(raw / 1000);
  const remainder = raw - wholeKg * 1000;
  const kg = remainder > TOLERANCE_GRAMS ? wholeKg + 1 : wholeKg;
  return Math.max(1, kg) * 1000;
};

/** A package ships free only when every item in it is marked free shipping. */
export const isPackageFreeShipping = (items) => items.length > 0 && items.every((i) => i.freeShipping === true);

/** Largest number of days in a courier ETD such as "2-3", "2-3 day", "1" → 3, 3, 1. */
export const parseEtdMaxDays = (etd, fallback = 3) => {
  const nums = String(etd ?? '').match(/\d+/g);
  if (!nums) return fallback;
  return Math.max(...nums.map(Number));
};

export const normaliseCourierService = (s) => String(s ?? '').trim().toUpperCase();

/**
 * Region names from our wilayah tables carry an administrative prefix ("KOTA BANDUNG",
 * "Kota Adm. Jakarta Selatan", "Kab. Sleman") but RajaOngkir's city_name does not
 * ("BANDUNG", "JAKARTA SELATAN"). Searching with the prefix matches the wrong place
 * ("Kota Bandung" → Kota Agung, Lampung), so strip it before searching and matching.
 */
export const normalizeCityName = (name) =>
  String(name ?? '')
    .trim()
    .replace(/^(kota|kabupaten|kab\.?)\s+(administrasi\s+|adm\.?\s+)?/i, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Freight / cargo products (JNE Trucking "JTR", "JTR<130", SiCepat "GOKIL", …) are for bulk
 * shipments with minimum weights — never offer them for a preloved parcel.
 */
const FREIGHT_SERVICE = /^(JTR|GOKIL|CARGO|KARGO|TRUCK)/i;
const FREIGHT_DESCRIPTION = /\b(trucking|cargo|kargo|freight)\b/i;
export const isParcelService = (option) => !FREIGHT_SERVICE.test(String(option?.service ?? '').trim()) && !FREIGHT_DESCRIPTION.test(String(option?.description ?? ''));

/** Parcel services only, cheapest first (the checkout pre-selects the first option). */
export const parcelOptions = (options) => (options ?? []).filter(isParcelService).sort((a, b) => a.cost - b.cost);
