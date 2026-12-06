import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { optionalAuthenticate, rateLimit, validateRequest } from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { observabilityController } from '../controllers/observability.controller';
import { pageViewBatchSchema } from '../validators/analytics.validator';

/**
 * Public telemetry beacon. Anonymous callers are accepted; a valid bearer
 * token attaches the user (invalid tokens are treated as anonymous, never
 * rejected). Budgeted per user, or per IP when anonymous.
 */
const telemetryRouter = Router();

/** `navigator.sendBeacon` posts `text/plain`; accept a JSON string body too. */
function parseTextJson(req: Request, _res: Response, next: NextFunction): void {
  if (typeof req.body === 'string') {
    try {
      req.body = JSON.parse(req.body) as unknown;
    } catch {
      req.body = {};
    }
  }
  next();
}

/**
 * @openapi
 * /telemetry/pageviews:
 *   post:
 *     tags: [Telemetry]
 *     summary: Record a batch of SPA page views (anonymous allowed)
 *     description: |
 *       Paths are re-normalized server-side (query/hash stripped; numeric ids,
 *       UUIDs, emails and long tokens replaced with `:id`; lowercased). The
 *       visitor id (signed-in user, else the optional anonymous `sid`) is only
 *       stored inside HyperLogLog sketches for unique counts. Rate limited
 *       (60 batches/min per user or IP). Also accepts a `text/plain` JSON body
 *       for `navigator.sendBeacon`.
 *     security:
 *       - bearerAuth: []
 *       - {}
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [views]
 *             properties:
 *               sid:
 *                 type: string
 *                 maxLength: 64
 *                 pattern: '^[A-Za-z0-9_-]+$'
 *                 description: Optional per-session anonymous id.
 *               views:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 20
 *                 items:
 *                   type: object
 *                   required: [path]
 *                   properties:
 *                     path: { type: string, maxLength: 200, example: /courses/42/lessons }
 *                     at: { type: string, format: date-time, description: 'Clamped to the last 24h.' }
 *     responses:
 *       200:
 *         description: Views recorded.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     accepted: { type: integer, example: 3 }
 *       400:
 *         description: Validation failed.
 *       429:
 *         description: Rate limited.
 */
telemetryRouter.post(
  '/pageviews',
  express.text({ type: 'text/plain', limit: '16kb' }),
  parseTextJson,
  optionalAuthenticate,
  rateLimit({ windowSeconds: 60, max: 60, scope: 'telemetry-pageviews', keyBy: 'user' }),
  validateRequest(pageViewBatchSchema, 'body'),
  asyncHandler((req, res) => observabilityController.ingestPageViews(req, res)),
);

export { telemetryRouter };
