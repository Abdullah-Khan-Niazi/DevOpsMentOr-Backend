import { z } from 'zod';

/** OPS-42: `GET /api/admin/analytics/activity?days=7|14|30`. */
export const activityTrendQuerySchema = z
  .object({
    days: z.coerce.number().int().min(1).max(90).default(14),
  })
  .strip();
/** `GET /api/admin/analytics/observability?range=24h|7d|30d`. */
export const observabilityQuerySchema = z
  .object({
    range: z.enum(['24h', '7d', '30d']).default('24h'),
  })
  .strip();

/**
 * `POST /api/telemetry/pageviews`: a batch of client page views. `sid` is an
 * optional per-session anonymous id used only for unique-visitor counts.
 */
export const pageViewBatchSchema = z
  .object({
    views: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(200),
            at: z.string().datetime({ offset: true }).optional(),
          })
          .strip(),
      )
      .min(1)
      .max(20),
    sid: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
  })
  .strip();

export type PageViewBatchInput = z.infer<typeof pageViewBatchSchema>;
