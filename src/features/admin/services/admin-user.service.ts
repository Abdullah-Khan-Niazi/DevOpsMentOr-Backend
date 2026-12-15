import { randomUUID } from 'crypto';
import { cacheKeys, redisClient } from '../../../app/cache/redis';
import { env } from '../../../app/config/env';
import { logger } from '../../../shared/logger';
import { emailService } from '../../../shared/services';
import { AUDIT_ACTIONS, ROLES } from '../../../shared/constants';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors';
import { membershipRepository } from '../../orgs/repositories/membership.repository';
import { orgRepository } from '../../orgs/repositories/org.repository';
import { orgService } from '../../orgs/services/org.service';
import type { AdminActor, AdminListFilter, AdminUserDetailDto, AdminUserListItem, PaginatedAdminData, PlatformAdminDto } from '../dto/admin.dto';
import type { IAdminUserRepository } from '../repositories/admin-user.repository';
import { adminUserRepository } from '../repositories/admin-user.repository';
import type { ISessionRepository } from '../../auth/repositories/session.repository';
import { sessionRepository } from '../../auth/repositories/session.repository';
import type { AuditLogService } from './audit-log.service';
import { auditLogService } from './audit-log.service';

export class AdminUserService {
  constructor(
    private readonly admins: IAdminUserRepository = adminUserRepository,
    private readonly audit: AuditLogService = auditLogService,
    private readonly sessionsRepo: ISessionRepository = sessionRepository,
  ) {}

  async listUsers(filter: AdminListFilter): Promise<PaginatedAdminData<AdminUserListItem>> {
    const { data, rolesByUser, total } = await this.admins.list(filter);

    const items: AdminUserListItem[] = data.map((user) => ({
      userId: user.userId,
      email: user.email,
      username: user.username,
      fullName: user.fullName,
      isActive: user.isActive,
      isBanned: user.isBanned,
      isVerified: user.isVerified,
      roles: rolesByUser.get(user.userId) ?? [],
      createdAt: user.createdAt.toISOString(),
      deletedAt: user.deletedAt ? user.deletedAt.toISOString() : null,
      organizationId: user.organizationId ?? null,
      organizationName: user.organizationName ?? null,
      country: user.country ?? null,
    }));

    return {
      data: items,
      total,
      page: filter.page,
      pageSize: filter.pageSize,
      totalPages: total === 0 ? 0 : Math.ceil(total / filter.pageSize),
    };
  }

  async inviteUsers(
    actor: AdminActor,
    payload: {
      emails: string[];
      type: 'individual_learner' | 'organization';
      organizationId?: number;
      role?: 'individual_learner' | 'org_admin' | 'professor' | 'org_student' | 'platform_admin';
    },
  ): Promise<{ sent: number; failed: number; failures: Array<{ email: string; reason: string }> }> {
    if (payload.role === 'platform_admin') {
      // Platform admins are invited through the dedicated admin-invite flow,
      // which has its own namespace and confirmation semantics. Member invites
      // must never mint platform administrators.
      throw new ForbiddenError(
        'Platform administrators cannot be invited through member invitations.',
      );
    }

    if (payload.type === 'organization' && !payload.organizationId) {
      throw new BadRequestError('Choose the organization these members are invited to.');
    }

    let sent = 0;
    let failed = 0;
    const failures: Array<{ email: string; reason: string }> = [];
    const roleToAssign = payload.role ?? (payload.type === 'organization' ? 'org_student' : 'individual_learner');
    const orgActor = { userId: actor.userId, ipAddress: actor.ipAddress, userAgent: actor.userAgent };
    const organization = payload.organizationId
      ? await orgRepository.findById(payload.organizationId)
      : null;
    if (payload.type === 'organization' && !organization) {
      throw new NotFoundError('Organization not found.');
    }

    for (const email of payload.emails) {
      const normalized = email.trim().toLowerCase();
      if (!normalized) continue;
      try {
        if (payload.type === 'organization' && roleToAssign === 'professor') {
          // Professors and org admins use their dedicated flows (same tokens, checks and
          // acceptance rules as invitations sent by the organization itself).
          await orgService.inviteProfessor(orgActor, payload.organizationId as number, normalized);
          sent++;
          continue;
        }
        if (payload.type === 'organization' && roleToAssign === 'org_admin') {
          await orgService.inviteOrgAdmin(orgActor, payload.organizationId as number, normalized);
          sent++;
          continue;
        }

        const existing = await orgRepository.findUserByEmail(normalized);
        if (
          existing &&
          payload.type === 'organization' &&
          (await membershipRepository.getRoleInOrg(existing.userId, payload.organizationId as number)) !== null
        ) {
          throw new ConflictError('This user already belongs to the organization.');
        }

        const token = randomUUID();
        const expiresAt = new Date(Date.now() + 72 * 3600 * 1000);
        const invitePayload = JSON.stringify({
          email: normalized,
          type: payload.type,
          organizationId: payload.organizationId ?? null,
          role: roleToAssign,
          invitedBy: actor.userId,
          createdAt: new Date().toISOString(),
          expiresAt: expiresAt.toISOString(),
        });
        // Member invites live in their own namespace; the platform-admin
        // accept endpoint only reads `admin_invite:*`, so a member token can
        // never be redeemed for platform privileges.
        await redisClient.set(cacheKeys.userInvite(token), invitePayload, 'EX', 72 * 3600);

        // The enrollment gateway redeems this token (preview, accept, or register).
        const inviteUrl = `${env.FRONTEND_URL}/enroll/accept?token=${token}`;
        await emailService.sendInvitationEmail(normalized, inviteUrl, token, {
          inviterName: 'A platform administrator',
          organizationName: organization?.name ?? null,
          roleLabel: payload.type === 'organization' ? 'a student' : 'a learner',
          expiresAt,
        });
        sent++;
      } catch (err) {
        logger.error({ err, email: normalized }, 'Failed to dispatch user invite');
        failed++;
        failures.push({
          email: normalized,
          reason: err instanceof Error && err.message ? err.message : 'Could not send this invitation.',
        });
      }
    }

    await this.audit.record({
      adminUserId: actor.userId,
      actorEmail: actor.email ?? null,
      action: AUDIT_ACTIONS.CREATE_USER,
      targetType: 'user_invites',
      targetId: payload.organizationId ?? null,
      changes: { type: payload.type, count: payload.emails.length, sent, failed, role: roleToAssign },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { sent, failed, failures };
  }

  async getUserDetail(userId: number): Promise<AdminUserDetailDto> {
    const detail = await this.admins.findDetail(userId);
    if (!detail) {
      throw new NotFoundError('User not found.');
    }
    return detail;
  }

  async banUser(
    actor: AdminActor,
    targetUserId: number,
    banReason: string,
  ): Promise<{ message: string }> {
    const target = await this.admins.findDetail(targetUserId);
    if (!target) {
      throw new NotFoundError('User not found.');
    }

    if (target.roles.includes(ROLES.PLATFORM_ADMIN)) {
      throw new ForbiddenError('CANNOT_BAN_ADMIN');
    }

    const before = { isBanned: target.isBanned, banReason: target.banReason };
    await this.admins.setBan(targetUserId, true, banReason);
    // A ban must take effect immediately, including already-issued tokens.
    await this.sessionsRepo.deactivateAllForUser(targetUserId);

    await this.audit.record({
      adminUserId: actor.userId,
      actorEmail: actor.email ?? null,
      action: AUDIT_ACTIONS.BAN_USER,
      targetType: 'user',
      targetId: targetUserId,
      changes: { before, after: { isBanned: true, banReason } },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { message: 'User banned successfully.' };
  }

  async unbanUser(actor: AdminActor, targetUserId: number): Promise<{ message: string }> {
    const target = await this.admins.findDetail(targetUserId);
    if (!target) {
      throw new NotFoundError('User not found.');
    }

    if (!target.isBanned) {
      throw new BadRequestError('User is not banned.');
    }

    const before = { isBanned: true, banReason: target.banReason };
    await this.admins.setBan(targetUserId, false, null);
    // Unban only clears pre-existing sessions (e.g. left over from data
    // written before ban-time revocation); the user must sign in afresh.
    await this.sessionsRepo.deactivateAllForUser(targetUserId);

    await this.audit.record({
      adminUserId: actor.userId,
      actorEmail: actor.email ?? null,
      action: AUDIT_ACTIONS.UNBAN_USER,
      targetType: 'user',
      targetId: targetUserId,
      changes: { before, after: { isBanned: false, banReason: null } },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { message: 'User unbanned successfully.' };
  }

  async deleteUser(actor: AdminActor, targetUserId: number): Promise<{ message: string }> {
    const target = await this.admins.findDetail(targetUserId);
    if (!target) {
      throw new NotFoundError('User not found.');
    }

    if (target.deletedAt) {
      throw new BadRequestError('User is already deleted.');
    }

    const before = { deletedAt: null };
    await this.admins.softDelete(targetUserId);
    // Soft deletion is a revocation too: no session may outlive the account.
    await this.sessionsRepo.deactivateAllForUser(targetUserId);

    await this.audit.record({
      adminUserId: actor.userId,
      actorEmail: actor.email ?? null,
      action: AUDIT_ACTIONS.DELETE_USER,
      targetType: 'user',
      targetId: targetUserId,
      changes: { before, after: { deletedAt: new Date().toISOString() } },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { message: 'User deleted successfully.' };
  }

  async restoreUser(actor: AdminActor, targetUserId: number): Promise<{ message: string }> {
    const target = await this.admins.findDetail(targetUserId);
    if (!target) {
      throw new NotFoundError('User not found.');
    }

    if (!target.deletedAt) {
      throw new BadRequestError('User is not deleted.');
    }

    const before = { deletedAt: target.deletedAt };
    await this.admins.restore(targetUserId);

    await this.audit.record({
      adminUserId: actor.userId,
      actorEmail: actor.email ?? null,
      action: AUDIT_ACTIONS.RESTORE_USER,
      targetType: 'user',
      targetId: targetUserId,
      changes: { before, after: { deletedAt: null } },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { message: 'User restored successfully.' };
  }

  async listPlatformAdmins(): Promise<PlatformAdminDto[]> {
    return this.admins.listPlatformAdmins();
  }

  /**
   * Revoke platform-admin access. The account stays and drops to the default learner role; every
   * session is signed out. You cannot revoke yourself and the last admin can never be revoked.
   */
  async revokePlatformAdmin(actor: AdminActor, targetUserId: number): Promise<{ message: string }> {
    if (actor.userId === targetUserId) {
      throw new ForbiddenError('You cannot revoke your own admin access. Ask another admin.');
    }
    const admins = await this.admins.listPlatformAdmins();
    const target = admins.find((a) => a.userId === targetUserId);
    if (!target) {
      throw new NotFoundError('That user is not a platform admin.');
    }
    if (admins.length <= 1) {
      throw new ConflictError('The last platform admin cannot be revoked.');
    }
    await this.admins.revokePlatformAdmin(targetUserId, actor.userId);
    await this.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.REVOKE_PLATFORM_ADMIN,
      targetType: 'user',
      targetId: targetUserId,
      changes: { email: target.email, role: { from: ROLES.PLATFORM_ADMIN, to: ROLES.INDIVIDUAL_LEARNER } },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
    return { message: 'Platform admin access revoked.' };
  }
}

export const adminUserService = new AdminUserService();