import { z } from 'zod';

const phone = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s.-]/g, ''))
  .refine((v) => /^(\+62|62|0)8\d{7,12}$/.test(v), 'Enter a valid Indonesian mobile number (08…)');

export const createAddressSchema = z.object({
  label: z.string().trim().min(1, 'Label is required').max(40),
  recipientName: z.string().trim().min(1, 'Recipient name is required').max(80),
  phone,
  street: z.string().trim().min(5, 'Street address is required').max(300),
  city: z.string().trim().min(1, 'City is required').max(80),
  province: z.string().trim().min(1, 'Province is required').max(80),
  postalCode: z.string().trim().max(10).optional().default(''),
  isDefault: z.boolean().default(false),
  isDefaultPickup: z.boolean().default(false),
  provinceCode: z.string().nullable().optional(),
  regencyCode: z.string().nullable().optional(),
  districtCode: z.string().nullable().optional(),
  villageCode: z.string().nullable().optional(),
});

export const updateAddressSchema = createAddressSchema.partial();
