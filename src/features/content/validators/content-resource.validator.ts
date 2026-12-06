import { z } from 'zod';

/** Owner path segment of `/admin/curriculum/:ownerType/:ownerId/resources` (plural, as in the URL). */
export const resourceOwnerParamSchema = z
  .object({
    ownerType: z.enum(['courses', 'modules', 'labs']),
    ownerId: z.coerce.number().int().positive(),
  })
  .strip();

export const resourceIdParamSchema = z
  .object({
    resourceId: z.coerce.number().int().positive(),
  })
  .strip();

export const attachResourceSchema = z
  .object({
    fileId: z.number().int().positive(),
    role: z.enum(['deck', 'video', 'attachment']),
    title: z.string().trim().min(1).max(255).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
  })
  .strict();

export const updateResourceSchema = z
  .object({
    title: z.string().trim().min(1).max(255).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
  })
  .strict()
  .refine((value) => value.title !== undefined || value.sortOrder !== undefined, {
    message: 'Provide at least one field to update.',
  });
