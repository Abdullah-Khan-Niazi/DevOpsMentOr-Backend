import { Router } from 'express';
import { authenticate, validateRequest } from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { requireOrgStaff } from '../../orgs/middleware/requireOrgMembership';
import { orgModerationController } from '../controllers/org-moderation.controller';
import {
  adminReportIdParamSchema,
  adminReportsQuerySchema,
  adminResolveReportSchema,
} from '../validators/community.validator';

/**
 * `/org/moderation/*`: the report queue for organization staff, limited to their own members
 * (org admin) or their own students (professor). Staff status and scope are resolved server-side.
 */
const orgModerationRouter = Router();

// Path-scoped on purpose: this router is mounted at the API root and must not guard other routes.
orgModerationRouter.use('/org/moderation', authenticate, requireOrgStaff());

orgModerationRouter.get(
  '/org/moderation/reports',
  validateRequest(adminReportsQuerySchema, 'query'),
  asyncHandler((req, res) => orgModerationController.listQueue(req, res)),
);

orgModerationRouter.patch(
  '/org/moderation/reports/:id/review',
  validateRequest(adminReportIdParamSchema, 'params'),
  asyncHandler((req, res) => orgModerationController.startReview(req, res)),
);

orgModerationRouter.patch(
  '/org/moderation/reports/:id/resolve',
  validateRequest(adminReportIdParamSchema, 'params'),
  validateRequest(adminResolveReportSchema),
  asyncHandler((req, res) => orgModerationController.resolveReport(req, res)),
);

orgModerationRouter.patch(
  '/org/moderation/reports/:id/dismiss',
  validateRequest(adminReportIdParamSchema, 'params'),
  asyncHandler((req, res) => orgModerationController.dismissReport(req, res)),
);

export { orgModerationRouter };
