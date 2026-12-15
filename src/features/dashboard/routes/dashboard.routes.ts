import { Router } from 'express';
import { PERMISSIONS } from '../../../shared/constants';
import { authenticate, authorizePermissions } from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { dashboardController } from '../controllers/dashboard.controller';

const dashboardRoutes = Router();

dashboardRoutes.use(authenticate);

/**
 * @openapi
 * /dashboard/summary:
 *   get:
 *     tags: [Dashboard]
 *     summary: Get dashboard summary
 *     security:
 *       - bearerAuth: []
 */
dashboardRoutes.get(
  '/summary',
  // Platform-wide user/role totals: platform administrators only (no consumer in the learner UI).
  authorizePermissions(PERMISSIONS.PLATFORM_ADMIN_ACCESS),
  asyncHandler((req, res) => dashboardController.getSummary(req, res)),
);

export { dashboardRoutes };
