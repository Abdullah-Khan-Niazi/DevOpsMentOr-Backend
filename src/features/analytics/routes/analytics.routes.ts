import { Router } from 'express';
import { PERMISSIONS } from '../../../shared/constants';
import {
  authenticate,
  authorizePermissions,
  validateRequest,
} from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { analyticsController } from '../controllers/analytics.controller';
import { observabilityController } from '../controllers/observability.controller';
import {
  activityTrendQuerySchema,
  observabilityQuerySchema,
} from '../validators/analytics.validator';

/**
 * F8 §07 route map OPS-41/42 (platform analytics), behind
 * `platform.analytics.read`. Responses contain anonymized aggregates only.
 */
const adminAnalyticsRouter = Router();

adminAnalyticsRouter.use(authenticate);

/** OPS-41: GET /api/admin/analytics/overview */
adminAnalyticsRouter.get(
  '/analytics/overview',
  authorizePermissions(PERMISSIONS.PLATFORM_ANALYTICS_READ),
  asyncHandler((req, res) => analyticsController.getOverview(req, res)),
);

/** OPS-42: GET /api/admin/analytics/activity?days=14 */
adminAnalyticsRouter.get(
  '/analytics/activity',
  authorizePermissions(PERMISSIONS.PLATFORM_ANALYTICS_READ),
  validateRequest(activityTrendQuerySchema, 'query'),
  asyncHandler((req, res) => analyticsController.getActivityTrend(req, res)),
);

/** Granular analytics: GET /api/admin/analytics/detailed */
adminAnalyticsRouter.get(
  '/analytics/detailed',
  authorizePermissions(PERMISSIONS.PLATFORM_ANALYTICS_READ),
  asyncHandler((req, res) => analyticsController.getDetailedAnalytics(req, res)),
);

/**
 * @openapi
 * /admin/analytics/observability:
 *   get:
 *     tags: [Analytics]
 *     summary: In-house observability dashboard (requests, DB, jobs, page views, revenue)
 *     description: |
 *       Aggregates recorded by the in-house observability recorders. Buckets are
 *       UTC hours for `24h` and UTC days for `7d`/`30d`; every series is
 *       zero-filled. Latency percentiles are estimated from a fixed histogram
 *       (5,10,25,50,100,250,500,1000,2500,5000,+inf ms; values beyond 5000 read
 *       as 5000). Route `errors` count 5xx responses. Revenue is cached for 60s;
 *       `refunds` is a count of refunded orders. Requires `platform.analytics.read`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: range
 *         schema: { type: string, enum: ['24h', '7d', '30d'], default: '24h' }
 *     responses:
 *       200:
 *         description: Observability metrics.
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
 *                     range: { type: string, enum: ['24h', '7d', '30d'] }
 *                     generatedAt: { type: string, format: date-time }
 *                     bucket: { type: string, enum: [hour, day] }
 *                     requests:
 *                       type: object
 *                       properties:
 *                         total: { type: integer }
 *                         errorRate: { type: number, description: '5xx share 0..1' }
 *                         clientErrorRate: { type: number, description: '4xx share 0..1' }
 *                         p50Ms: { type: number }
 *                         p95Ms: { type: number }
 *                         p99Ms: { type: number }
 *                         requestsPerMinute: { type: number }
 *                         series:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               bucket: { type: string, format: date-time }
 *                               count: { type: integer }
 *                               errors: { type: integer }
 *                               p95Ms: { type: number }
 *                         statusBreakdown:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               status: { type: string, enum: ['2xx', '3xx', '4xx', '5xx'] }
 *                               count: { type: integer }
 *                         topRoutes: { type: array, items: { $ref: '#/components/schemas/ObsRouteStat' } }
 *                         slowestRoutes: { type: array, items: { $ref: '#/components/schemas/ObsRouteStat' } }
 *                     database:
 *                       type: object
 *                       properties:
 *                         totalQueries: { type: integer }
 *                         avgMs: { type: number }
 *                         p95Ms: { type: number }
 *                         slowCount: { type: integer }
 *                         slowThresholdMs: { type: integer }
 *                         series:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               bucket: { type: string, format: date-time }
 *                               count: { type: integer }
 *                               avgMs: { type: number }
 *                         topQueries: { type: array, items: { $ref: '#/components/schemas/ObsQueryStat' } }
 *                         heaviestQueries: { type: array, items: { $ref: '#/components/schemas/ObsQueryStat' } }
 *                         slowQueries:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               fingerprint: { type: string }
 *                               durationMs: { type: number }
 *                               at: { type: string, format: date-time }
 *                     jobs:
 *                       type: object
 *                       properties:
 *                         items:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               name: { type: string }
 *                               label: { type: string }
 *                               intervalSeconds: { type: integer }
 *                               lastRunAt: { type: string, format: date-time, nullable: true }
 *                               lastDurationMs: { type: number, nullable: true }
 *                               lastStatus: { type: string, enum: [succeeded, failed, running, never] }
 *                               lastError: { type: string, nullable: true }
 *                               nextRunAt: { type: string, format: date-time, nullable: true }
 *                               succeeded: { type: integer }
 *                               failed: { type: integer }
 *                         recentFailures:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               name: { type: string }
 *                               label: { type: string }
 *                               at: { type: string, format: date-time }
 *                               durationMs: { type: number }
 *                               error: { type: string }
 *                         totals:
 *                           type: object
 *                           properties:
 *                             succeeded: { type: integer }
 *                             failed: { type: integer }
 *                     pageViews:
 *                       type: object
 *                       properties:
 *                         total: { type: integer }
 *                         uniqueVisitors: { type: integer }
 *                         series:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               bucket: { type: string, format: date-time }
 *                               views: { type: integer }
 *                               visitors: { type: integer }
 *                         topPages:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               path: { type: string }
 *                               views: { type: integer }
 *                               visitors: { type: integer }
 *                     revenue:
 *                       type: object
 *                       properties:
 *                         hasData: { type: boolean }
 *                         currency: { type: string, example: USD }
 *                         totalInRange: { type: number }
 *                         mrr: { type: number }
 *                         activeSubscriptions: { type: integer }
 *                         newSubscriptions: { type: integer }
 *                         churnedSubscriptions: { type: integer }
 *                         failedPayments: { type: integer }
 *                         refunds: { type: integer }
 *                         series:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               bucket: { type: string, format: date-time }
 *                               amount: { type: number }
 *                         byPlan:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               plan: { type: string }
 *                               subscriptions: { type: integer }
 *                               mrr: { type: number }
 *       400:
 *         description: Invalid range.
 *       403:
 *         description: Missing platform.analytics.read.
 */
adminAnalyticsRouter.get(
  '/analytics/observability',
  authorizePermissions(PERMISSIONS.PLATFORM_ANALYTICS_READ),
  validateRequest(observabilityQuerySchema, 'query'),
  asyncHandler((req, res) => observabilityController.getObservability(req, res)),
);

export { adminAnalyticsRouter };