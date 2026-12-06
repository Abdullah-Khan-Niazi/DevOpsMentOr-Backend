import { z } from 'zod';

export const labImageIdParamSchema = z
  .object({
    imageId: z.coerce.number().int().positive(),
  })
  .strip();

export const updateLabImageSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Use lowercase letters, digits, dots, dashes or underscores.')
      .optional(),
    description: z.string().max(2000).nullable().optional(),
    defaultCpu: z.number().int().min(1).max(8).optional(),
    defaultRamMb: z.number().int().min(256).max(16384).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'Provide at least one field to update.',
  });
