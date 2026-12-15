import { randomBytes, randomUUID } from 'crypto';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { cacheKeys, redisClient } from '../../../app/cache/redis';
import { db, userRoles, users, roles } from '../../../app/database';
import { HTTP_STATUS, ROLES } from '../../../shared/constants';
import { AppError, BadRequestError, ConflictError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { env } from '../../../app/config/env';
import { emailService, passwordService } from '../../../shared/services';
import type {
  AcceptAdminInviteDto,
  AdminInviteDto,
  PendingAdminInvite,
} from '../dto/auth.dto';

/**
 * Platform admin invitation lifecycle.
 *
 * Invitation tokens are stored in Redis (`admin_invite:{token}`) with the
 * invitee email, full name and expiry. The `otp_codes` table cannot host the
 * invite sentinel (user_id FK is NOT NULL in devops_db.sql), so Redis is the
 * sanctioned store for this transient primitive, consistent with the F1
 * contract's Redis-backed session/revocation primitives.
 */
const platformAdminInvitePayloadSchema = z.object({
  purpose: z.literal('platform_admin'),
  email: z.string().email(),
  fullName: z.string().min(1),
  expiresAt: z.string().datetime(),
});

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export class AdminInviteService {
  private readonly ttlSeconds: number;

  constructor() {
    this.ttlSeconds = env.INVITE_TTL_HOURS * 60 * 60;
  }

  async sendInvite(rawInput: AdminInviteDto): Promise<void> {
    // Addresses are compared case-insensitively everywhere else; store one canonical form.
    const input = { ...rawInput, email: rawInput.email.trim().toLowerCase() };
    const existing = await this.findExistingAdminByEmail(input.email);

    if (existing) {
      throw new ConflictError('This user is already a platform admin.');
    }

    const pending = await this.findPendingByEmail(input.email);
    if (pending) {
      throw new ConflictError('A pending invitation already exists for this email.');
    }

    const token = randomUUID();
    const expiresAt = new Date(Date.now() + this.ttlSeconds * 1000);
    const payload = JSON.stringify({
      // Purpose marker: the accept handler refuses anything that is not an
      // explicit platform-admin invitation.
      purpose: 'platform_admin' as const,
      email: input.email,
      fullName: input.fullName,
      expiresAt: expiresAt.toISOString(),
    });

    await redisClient.set(cacheKeys.adminInvite(token), payload, 'EX', this.ttlSeconds);

    const inviteUrl = `${env.FRONTEND_URL}/admin/accept-invite?token=${token}&email=${encodeURIComponent(input.email)}`;
    try {
      await emailService.sendInvitationEmail(input.email, inviteUrl, undefined, {
        inviterName: 'A platform administrator',
        roleLabel: 'a platform administrator',
        expiresAt,
      });
    } catch (err) {
      // Without a delivered email the token is unreachable: do not leave a pending
      // invitation that blocks the next attempt with "already exists".
      await redisClient.del(cacheKeys.adminInvite(token)).catch(() => undefined);
      logger.warn({ err, email: input.email }, 'Platform admin invitation email not delivered');
      throw new AppError(
        'The invitation email could not be delivered right now. Nothing was created; try again in a minute.',
        HTTP_STATUS.SERVICE_UNAVAILABLE,
      );
    }
    logger.info({ email: input.email }, 'Platform admin invitation sent');
  }

  /** Public check used by the accept page before it asks for a password. */
  async previewInvite(token: string): Promise<{
    email: string;
    fullName: string;
    expiresAt: string;
    accountExists: boolean;
  }> {
    const raw = token.length >= 16 && token.length <= 256
      ? await redisClient.get(cacheKeys.adminInvite(token))
      : null;
    const parsed = raw ? platformAdminInvitePayloadSchema.safeParse(safeJsonParse(raw)) : null;
    if (!parsed || !parsed.success || new Date(parsed.data.expiresAt).getTime() <= Date.now()) {
      throw new BadRequestError(
        'This invitation is invalid, expired or already used. Ask the administrator who invited you to send a new one.',
      );
    }
    const existing = await db.query.users.findFirst({
      where: eq(users.email, parsed.data.email.trim().toLowerCase()),
    });
    return {
      email: parsed.data.email,
      fullName: parsed.data.fullName,
      expiresAt: parsed.data.expiresAt,
      accountExists: Boolean(existing),
    };
  }

  async acceptInvite(input: AcceptAdminInviteDto): Promise<void> {
    const raw = await redisClient.get(cacheKeys.adminInvite(input.token));

    if (!raw) {
      throw new BadRequestError('This invitation is invalid or has expired.');
    }

    const parsed = platformAdminInvitePayloadSchema.safeParse(safeJsonParse(raw));
    if (!parsed.success) {
      // Malformed or wrong-purpose payloads are unusable; remove them so they
      // cannot be retried, and fail with a single clear message.
      await redisClient.del(cacheKeys.adminInvite(input.token));
      throw new BadRequestError('This invitation is invalid or has expired.');
    }

    const invite = parsed.data;

    const email = input.email.trim().toLowerCase();
    if (invite.email.trim().toLowerCase() !== email) {
      throw new BadRequestError('The invitation does not match this email address.');
    }

    if (new Date(invite.expiresAt).getTime() <= Date.now()) {
      await redisClient.del(cacheKeys.adminInvite(input.token));
      throw new BadRequestError('This invitation has expired.');
    }

    const role = await db.query.roles.findFirst({
      where: eq(roles.roleName, ROLES.PLATFORM_ADMIN),
    });

    if (!role) {
      throw new Error('platform_admin role is not seeded.');
    }

    const existingUser = await db.query.users.findFirst({ where: eq(users.email, email) });
    if (existingUser) {
      // The address already has an account: it keeps its own identity and password, and the
      // invitation only adds the platform-admin role. The current password proves ownership.
      const passwordOk =
        existingUser.passwordHash !== '' &&
        (await passwordService.compare(input.password, existingUser.passwordHash));
      if (!passwordOk) {
        throw new BadRequestError(
          'An account with this email already exists. Enter that account\'s current password to accept the invitation.',
        );
      }
      await db
        .insert(userRoles)
        .values({ userId: existingUser.userId, roleId: role.roleId })
        .onDuplicateKeyUpdate({ set: { roleId: role.roleId } });
    } else {
      const passwordHash = await passwordService.hash(input.password);
      const salt = randomBytes(16).toString('hex');

      await db.transaction(async (tx) => {
        const inserted = await tx.insert(users).values({
          username: input.username,
          email,
          passwordHash,
          salt,
          // The name the inviting admin typed is authoritative; the form never asks again.
          fullName: invite.fullName,
          isVerified: true,
          isActive: true,
          isBanned: false,
          deletedAt: null,
        });

        const userId = inserted[0]?.insertId;
        if (!userId) {
          throw new Error('Failed to create invited admin user.');
        }

        await tx.insert(userRoles).values({ userId, roleId: role.roleId });
      });
    }

    await redisClient.del(cacheKeys.adminInvite(input.token));
    logger.info({ email: input.email }, 'Platform admin invitation accepted');
  }

  async revokeInvite(token: string): Promise<void> {
    const removed = await redisClient.del(cacheKeys.adminInvite(token));
    if (removed === 0) {
      throw new BadRequestError('Invitation not found or already consumed.');
    }
  }

  async listPending(): Promise<PendingAdminInvite[]> {
    const keys = await redisClient.keys(`${cacheKeys.adminInvite('*')}`);

    if (keys.length === 0) {
      return [];
    }

    const values = await redisClient.mget(keys);
    const invites: PendingAdminInvite[] = [];

    for (let i = 0; i < keys.length; i++) {
      const raw = values[i];
      if (!raw) {
        continue;
      }

      const parsed = platformAdminInvitePayloadSchema.safeParse(safeJsonParse(raw));
      if (!parsed.success) {
        logger.warn(
          { key: keys[i] },
          'Skipping malformed platform-admin invite payload in Redis',
        );
        continue;
      }

      invites.push({
        id: keys[i].replace(cacheKeys.adminInvite(''), ''),
        email: parsed.data.email,
        fullName: parsed.data.fullName,
        expiresAt: parsed.data.expiresAt,
      });
    }

    return invites;
  }

  private async findExistingAdminByEmail(email: string): Promise<boolean> {
    const adminRole = await db.query.roles.findFirst({
      where: eq(roles.roleName, ROLES.PLATFORM_ADMIN),
    });

    if (!adminRole) {
      return false;
    }

    const user = await db.query.users.findFirst({ where: eq(users.email, email) });
    if (!user) {
      return false;
    }

    const rows = await db
      .select({ userId: userRoles.userId })
      .from(userRoles)
      .where(
        and(
          eq(userRoles.userId, user.userId),
          eq(userRoles.roleId, adminRole.roleId),
        ),
      )
      .limit(1);

    return rows.length > 0;
  }

  private async findPendingByEmail(email: string): Promise<PendingAdminInvite | null> {
    const invites = await this.listPending();
    return invites.find((invite) => invite.email === email) ?? null;
  }
}

export const adminInviteService = new AdminInviteService();