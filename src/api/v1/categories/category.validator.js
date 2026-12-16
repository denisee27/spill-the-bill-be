import { z } from 'zod';

export const createCategorySchema = z.object({
  name: z.string().trim().min(2).max(50),
  parentId: z.string().uuid().nullable().optional(),
  description: z.string().trim().max(200).nullable().optional(),
  imageUrl: z.string().max(500).nullable().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  isActive: z.boolean().optional(),
});

export const updateCategorySchema = createCategorySchema.partial();
