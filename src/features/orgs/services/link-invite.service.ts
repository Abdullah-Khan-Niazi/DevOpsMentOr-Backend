import { redisClient, cacheKeys } from '../../../app/cache/redis';
import { ROLES } from '../../../shared/constants';
import { BadRequestError, ConflictError, ERROR_CODES, ForbiddenError, NotFoundError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import type { EnrollmentAcceptedDto, InviteKind, InvitePreviewDto } from '../dto/org.dto';
import { membershipRepository } from '../repositories/membership.repository';
import { orgRepository, orgScopeRepository } from '../repositories/org.repository';
import { orgService } from './org.service';

/**
 * Invitations that live in Redis rather than in `team_invitations`:
 *  - `org_admin_invite:{token}`  organization administrator invitations
 *  - `user_invite:{token}`       platform-admin "Invite users" for learners and org students
 *
 * Both are redeemed through the same public enrollment gateway
 * (`/enroll/accept`) as class and professor invitations, so every
 * invitation email lands on one page that explains what is on offer.
 */
type LinkRole = 'org_admin' | 'org_student' | 'learner';

export interface LinkInvite {
  token: string;
  source: 'org_admin_invite' | 'user_invite';
  role: LinkRole;
  email: string;
  orgId: number | null;
  invitedBy: number | null;
  expiresAt: Date;
}

const ORG_ADMIN_KEY = (token: string): string => `org_admin_invite:${token}`;

function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asDate(value: unknown, fallbackMs: number): Date {
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(fallbackMs);
}

/** Returns the Redis-backed invitation for a token, or null when there is none. */
export async function readLinkInvite(token: string): Promise<LinkInvite | null> {
  if (typeof token !== 'string' || token.length < 16 || token.length > 256) {
    return null;
  }

  const adminPayload = parseJson(await redisClient.get(ORG_ADMIN_KEY(token)));
  if (adminPayload && typeof adminPayload.email === 'string' && typeof adminPayload.orgId === 'number') {
    const ttl = await redisClient.ttl(ORG_ADMIN_KEY(token));
    return {
      token,
      source: 'org_admin_invite',
      role: 'org_admin',
      email: adminPayload.email.trim().toLowerCase(),
      orgId: adminPayload.orgId,
      invitedBy: typeof adminPayload.invitedBy === 'number' ? adminPayload.invitedBy : null,
      expiresAt: asDate(adminPayload.expiresAt, Date.now() + Math.max(ttl, 0) * 1000),
    };
  }

  const userPayload = parseJson(await redisClient.get(cacheKeys.userInvite(token)));
  if (userPayload && typeof userPayload.email === 'string') {
    const ttl = await redisClient.ttl(cacheKeys.userInvite(token));
    const role = userPayload.role;
    const orgId = typeof userPayload.organizationId === 'number' ? userPayload.organizationId : null;
    const linkRole: LinkRole =
      role === 'org_student' && orgId !== null ? 'org_student' : 'learner';
    return {
      token,
      source: 'user_invite',
      role: linkRole,
      email: userPayload.email.trim().toLowerCase(),
      orgId: linkRole === 'org_student' ? orgId : null,
      invitedBy: typeof userPayload.invitedBy === 'number' ? userPayload.invitedBy : null,
      expiresAt: asDate(userPayload.expiresAt, Date.now() + Math.max(ttl, 0) * 1000),
    };
  }

  return null;
}

function kindOf(role: LinkRole): InviteKind {
  return role;
}

export class LinkInviteService {
  async preview(invite: LinkInvite): Promise<InvitePreviewDto> {
    let organizationName = '';
    if (invite.orgId !== null) {
      const org = await orgRepository.findById(invite.orgId);
      if (!org) {
        throw new NotFoundError('The inviting organization no longer exists.');
      }
      organizationName = org.name;
    }

    const inviter = invite.invitedBy ? await orgRepository.findUserById(invite.invitedBy) : null;
    const existing = await orgRepository.findUserByEmail(invite.email);

    return {
      kind: kindOf(invite.role),
      inviteeEmail: invite.email,
      className: null,
      organizationName,
      inviterName: inviter?.fullName?.trim() || null,
      accountExists: Boolean(existing),
      status: invite.expiresAt.getTime() < Date.now() ? 'expired' : 'pending',
      expiresAt: invite.expiresAt.toISOString(),
    };
  }

  /** Redeems the invitation for an existing, authenticated account. */
  async accept(userId: number, invite: LinkInvite): Promise<EnrollmentAcceptedDto> {
    const user = await orgRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundError('User not found.');
    }
    if (user.email.trim().toLowerCase() !== invite.email) {
      throw new ForbiddenError('This invitation was issued to a different email address.');
    }
    if (invite.expiresAt.getTime() < Date.now()) {
      throw new BadRequestError('INVITE_EXPIRED: this invitation has expired.');
    }

    if (invite.source === 'org_admin_invite') {
      // Claims the Redis token atomically and grants the org_admin role.
      const detail = await orgService.acceptOrgAdmin(userId, invite.token);
      return { kind: 'org_admin', className: null, organizationName: detail.name ?? '' };
    }

    const claimed = await redisClient.del(cacheKeys.userInvite(invite.token));
    if (claimed !== 1) {
      throw new BadRequestError('INVITE_ALREADY_USED: this invitation has already been used.');
    }

    if (invite.role === 'learner' || invite.orgId === null) {
      return { kind: 'learner', className: null, organizationName: '' };
    }

    try {
      const org = await orgRepository.findById(invite.orgId);
      if (!org) {
        throw new NotFoundError('The inviting organization no longer exists.');
      }
      const roleInOrg = await membershipRepository.getRoleInOrg(userId, invite.orgId);
      if (roleInOrg !== null) {
        throw new ConflictError('You are already a member of this organization.', [
          { code: ERROR_CODES.ALREADY_MEMBER, role: roleInOrg },
        ]);
      }
      const emailDomain = await orgRepository.getEmailDomain(invite.orgId);
      if (emailDomain && user.email.trim().toLowerCase().split('@')[1] !== emailDomain.toLowerCase()) {
        throw new ForbiddenError(
          `Only members with a @${emailDomain} email address may join this organization.`,
        );
      }
      if (!(await orgRepository.hasRole(userId, ROLES.ORG_STUDENT))) {
        await orgRepository.assignRole(userId, await orgRepository.findRoleId(ROLES.ORG_STUDENT));
      }
      await orgScopeRepository.setOrgIdWithRole(userId, invite.orgId, ROLES.ORG_STUDENT);
      return { kind: 'org_student', className: null, organizationName: org.name };
    } catch (err) {
      // Nothing was granted: put the invitation back so it can be retried or fixed.
      await redisClient
        .set(
          cacheKeys.userInvite(invite.token),
          JSON.stringify({
            email: invite.email,
            type: invite.orgId === null ? 'individual_learner' : 'organization',
            organizationId: invite.orgId,
            role: invite.role,
            invitedBy: invite.invitedBy,
            expiresAt: invite.expiresAt.toISOString(),
          }),
          'EX',
          Math.max(1, Math.ceil((invite.expiresAt.getTime() - Date.now()) / 1000)),
        )
        .catch((restoreErr: unknown) =>
          logger.warn({ restoreErr }, 'Could not restore a user invitation after a failed accept'),
        );
      throw err;
    }
  }
}

export const linkInviteService = new LinkInviteService();
