import type { Request, Response } from 'express';
import { ROLES } from '../../../shared/constants';
import { ForbiddenError } from '../../../shared/errors';
import { sendSuccess } from '../../../shared/utils';
import { membershipRepository } from '../../orgs/repositories/membership.repository';
import type { ModerationScope } from '../repositories/community.repository';
import type { AdminActor, AdminModerationService } from '../services/admin-moderation.service';
import { adminModerationService } from '../services/admin-moderation.service';

/**
 * Moderation for organization staff. The scope is derived from the session (never from the request):
 * an org admin moderates their own organization's members, a professor only the students of classes
 * they teach. Platform admins use the platform queue instead.
 */
export class OrgModerationController {
  constructor(private readonly service: AdminModerationService = adminModerationService) {}

  private actor(req: Request): AdminActor {
    return {
      userId: Number(req.user?.sub),
      ipAddress: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    };
  }

  /** `requireOrgStaff` has already put the caller's organization on the request. */
  private async scope(req: Request): Promise<ModerationScope> {
    const userId = Number(req.user?.sub);
    const organizationId = (req as Request & { orgId?: number }).orgId;
    const roles = new Set(req.user?.roles ?? []);
    const membershipRole = await membershipRepository.getActiveRole(userId);
    const role =
      membershipRole ??
      (roles.has(ROLES.ORG_ADMIN) ? 'org_admin' : roles.has(ROLES.PROFESSOR) ? 'professor' : null);
    if (role === 'org_admin' && organizationId) {
      return { kind: 'org_admin', organizationId };
    }
    if (role === 'professor') {
      return { kind: 'professor', professorUserId: userId };
    }
    throw new ForbiddenError('Only organization admins and professors can moderate.');
  }

  async listQueue(req: Request, res: Response): Promise<Response> {
    const result = await this.service.listQueue(
      req.query.status as 'pending' | 'reviewing' | 'resolved' | 'dismissed' | undefined,
      Number(req.query.page),
      Number(req.query.limit),
      await this.scope(req),
    );
    return sendSuccess(res, result, 'Reports retrieved successfully.');
  }

  async startReview(req: Request, res: Response): Promise<Response> {
    const report = await this.service.startReview(
      this.actor(req),
      Number(req.params.id),
      await this.scope(req),
    );
    return sendSuccess(res, report, 'Report is now under review.');
  }

  async resolveReport(req: Request, res: Response): Promise<Response> {
    const { removeContent } = (req.body ?? {}) as { removeContent?: boolean };
    const report = await this.service.resolveReport(
      this.actor(req),
      Number(req.params.id),
      removeContent === true,
      await this.scope(req),
    );
    return sendSuccess(res, report, 'Report resolved.');
  }

  async dismissReport(req: Request, res: Response): Promise<Response> {
    const report = await this.service.dismissReport(
      this.actor(req),
      Number(req.params.id),
      await this.scope(req),
    );
    return sendSuccess(res, report, 'Report dismissed.');
  }
}

export const orgModerationController = new OrgModerationController();
