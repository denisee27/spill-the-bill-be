import { z } from 'zod';
import { BadRequestError } from '../errors/http-errors.js';

// Couriers the rate API supports (RajaOngkir Komerce). The superadmin enables a subset.
export const SUPPORTED_COURIERS = {
  jne: 'JNE',
  jnt: 'J&T Express',
  sicepat: 'SiCepat',
  anteraja: 'AnterAja',
  pos: 'POS Indonesia',
  tiki: 'TIKI',
  ninja: 'Ninja Xpress',
  lion: 'Lion Parcel',
  ide: 'ID Express',
  sap: 'SAP Express',
  wahana: 'Wahana',
};

const updateSchema = z
  .object({
    commissionPercent: z.number().min(0).max(50).optional(),
    withdrawalFee: z.number().int().min(0).max(100000).optional(),
    minWithdrawal: z.number().int().min(10000).max(10000000).optional(),
    enabledCouriers: z.array(z.enum(Object.keys(SUPPORTED_COURIERS))).min(1).optional(),
    holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional(),
  })
  .strict();

const CACHE_MS = 30_000;

export const makeSettingsService = ({ prisma }) => {
  let cached = null;
  let cachedAt = 0;

  const get = async () => {
    if (cached && Date.now() - cachedAt < CACHE_MS) return cached;
    cached = await prisma.platformSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    cachedAt = Date.now();
    return cached;
  };

  const update = async (input) => {
    const parsed = updateSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestError(parsed.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join(', '));
    cached = await prisma.platformSetting.update({ where: { id: 1 }, data: parsed.data });
    cachedAt = Date.now();
    return cached;
  };

  const couriers = async () => {
    const s = await get();
    return s.enabledCouriers.filter((c) => SUPPORTED_COURIERS[c]).map((code) => ({ code, name: SUPPORTED_COURIERS[code] }));
  };

  const invalidate = () => { cached = null; };

  return { get, update, couriers, invalidate };
};
