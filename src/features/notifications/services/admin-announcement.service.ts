import { AUDIT_ACTIONS } from '../../../shared/constants';
import { BadRequestError, NotFoundError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { eq } from 'drizzle-orm';
import { env } from '../../../app/config';
import { db } from '../../../app/database';
import { users } from '../../../app/database/schema';
import type { AdminAnnouncementDto, AdminAnnouncementPageDto } from '../dto/notifications.dto';
import type { INotificationsRepository } from '../repositories/notifications.repository';
import { notificationsRepository } from '../repositories/notifications.repository';
import type { AuditLogService } from '../../../features/admin/services/audit-log.service';
import { auditLogService } from '../../../features/admin/services/audit-log.service';
import type { EmailAdapter } from '../adapters/email.adapter';
import { emailAdapter } from '../adapters/email.adapter';

const BATCH_SIZE = 20;
const BATCH_PAUSE_MS = 1_000;

/** Identity of the platform admin performing the mutation (for audit rows). */
export interface AdminActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * F8 §08 platform-admin announcement publishing. Draft rows
 * (`is_published = FALSE`) are only visible here; publishing stamps
 * `published_at` and optionally fan-outs an email notice (via the
 * announcement template) to learners with email notifications enabled.
 */
export interface AdminAnnouncementServiceDeps {
  repo: Pick<
    INotificationsRepository,
    | 'insertAnnouncement'
    | 'findAnnouncement'
    | 'updateAnnouncement'
    | 'deleteAnnouncement'
    | 'listAnnouncements'
    | 'listAnnouncementsPage'
    | 'listAnnouncementEmailRecipients'
    | 'wasAnnouncementEmailed'
  >;
  /** Looks up the acting admin's own address (the only recipient outside production). */
  findActorEmail(userId: number): Promise<{ email: string; fullName: string | null } | null>;
  audit: Pick<AuditLogService, 'record'>;
  email: Pick<EmailAdapter, 'dispatch'>;
}

function defaultDeps(): AdminAnnouncementServiceDeps {
  return {
    repo: notificationsRepository,
    audit: auditLogService,
    email: emailAdapter,
    findActorEmail: async (userId) => {
      const rows = await db
        .select({ email: users.email, fullName: users.fullName })
        .from(users)
        .where(eq(users.userId, userId))
        .limit(1);
      return rows[0] ?? null;
    },
  };
}

function toDto(row: {
  announcementId: number;
  title: string;
  content: string;
  announcementType: 'general' | 'maintenance' | 'feature' | 'security' | 'event';
  priority: 'low' | 'medium' | 'high' | 'critical';
  isPublished: boolean;
  publishedAt: Date | null;
  expiresAt: Date | null;
  createdBy: number;
  createdAt: Date;
  updatedAt: Date;
}): AdminAnnouncementDto {
  return {
    announcementId: row.announcementId,
    title: row.title,
    content: row.content,
    announcementType: row.announcementType,
    priority: row.priority,
    isPublished: row.isPublished,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class AdminAnnouncementService {
  constructor(private readonly deps: AdminAnnouncementServiceDeps = defaultDeps()) {}

  /** OPS-21: create an announcement (draft or immediately published). */
  async create(
    actor: AdminActor,
    input: {
      title: string;
      content: string;
      announcementType: 'general' | 'maintenance' | 'feature' | 'security' | 'event';
      priority: 'low' | 'medium' | 'high' | 'critical';
      isPublished: boolean;
      expiresAt: Date | null;
    },
  ): Promise<AdminAnnouncementDto> {
    const announcementId = await this.deps.repo.insertAnnouncement({
      ...input,
      createdBy: actor.userId,
    });
    const row = await this.deps.repo.findAnnouncement(announcementId);
    if (!row) {
      throw new Error('Announcement creation failed.');
    }

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.CREATE_ANNOUNCEMENT,
      targetType: 'announcement',
      targetId: announcementId,
      changes: { title: input.title, isPublished: input.isPublished },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return toDto(row);
  }

  /** OPS-22: edit an announcement (draft and published rows alike). */
  async update(
    actor: AdminActor,
    announcementId: number,
    patch: {
      title?: string;
      content?: string;
      announcementType?: 'general' | 'maintenance' | 'feature' | 'security' | 'event';
      priority?: 'low' | 'medium' | 'high' | 'critical';
      expiresAt?: Date | null;
    },
  ): Promise<AdminAnnouncementDto> {
    const existing = await this.deps.repo.findAnnouncement(announcementId);
    if (!existing) {
      throw new NotFoundError('Announcement not found.');
    }

    await this.deps.repo.updateAnnouncement(announcementId, patch);

    const updated = await this.deps.repo.findAnnouncement(announcementId);
    if (!updated) {
      throw new NotFoundError('Announcement not found.');
    }

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.UPDATE_ANNOUNCEMENT,
      targetType: 'announcement',
      targetId: announcementId,
      changes: { before: { title: existing.title }, after: { title: updated.title } },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return toDto(updated);
  }

  /**
   * OPS-23: publish an announcement, stamping `published_at` exactly once. With `sendEmail` the
   * announcement is also emailed (announcement_notice template) to everyone who has not opted out.
   * The email goes out once per announcement: unpublishing and republishing never resends it.
   * Outside production only the acting admin receives it, so a test publish cannot mail real users.
   */
  async publish(
    actor: AdminActor,
    announcementId: number,
    options: { sendEmail?: boolean } = {},
  ): Promise<AdminAnnouncementDto & { emailRecipients: number | null }> {
    const existing = await this.deps.repo.findAnnouncement(announcementId);
    if (!existing) {
      throw new NotFoundError('Announcement not found.');
    }

    const emailNow = options.sendEmail === true && !existing.isPublished;
    if (emailNow && (await this.deps.repo.wasAnnouncementEmailed(announcementId))) {
      throw new BadRequestError('This announcement was already emailed. Publish it without email.');
    }

    if (!existing.isPublished) {
      await this.deps.repo.updateAnnouncement(announcementId, {
        isPublished: true,
        publishedAt: new Date(),
      });
    }

    const updated = await this.deps.repo.findAnnouncement(announcementId);
    if (!updated) {
      throw new NotFoundError('Announcement not found.');
    }

    let emailRecipients: number | null = null;
    if (emailNow) {
      emailRecipients = await this.startEmailFanOut(actor, updated);
    }

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.PUBLISH_ANNOUNCEMENT,
      targetType: 'announcement',
      targetId: announcementId,
      changes: {
        published: true,
        publishedAt: updated.publishedAt?.toISOString() ?? null,
        emailRecipients,
      },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { ...toDto(updated), emailRecipients };
  }

  /**
   * Counts the recipients, records the one-time email marker, then sends in the background in
   * batches so the publish request returns at once. Returns the number of recipients.
   */
  private async startEmailFanOut(
    actor: AdminActor,
    announcement: { announcementId: number; title: string; content: string },
  ): Promise<number> {
    const productionAudience = env.NODE_ENV === 'production';
    let recipients: Array<{ userId: number; email: string; fullName: string | null }> = [];

    if (productionAudience) {
      for (let afterId = 0; ;) {
        const page = await this.deps.repo.listAnnouncementEmailRecipients(afterId, 500);
        if (page.length === 0) break;
        recipients = recipients.concat(page);
        afterId = page[page.length - 1]!.userId;
      }
    } else {
      const self = await this.deps.findActorEmail(actor.userId);
      recipients = self ? [{ userId: actor.userId, ...self }] : [];
    }

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.EMAIL_ANNOUNCEMENT,
      targetType: 'announcement',
      targetId: announcement.announcementId,
      changes: {
        recipients: recipients.length,
        audience: productionAudience ? 'all' : 'actor-only',
      },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    setImmediate(() => {
      void this.sendInBatches(announcement, recipients);
    });
    return recipients.length;
  }

  private async sendInBatches(
    announcement: { announcementId: number; title: string; content: string },
    recipients: Array<{ email: string; fullName: string | null }>,
  ): Promise<void> {
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((r) =>
          this.deps.email.dispatch('announcement_notice', r.email, r.fullName ?? r.email, {
            announcementTitle: announcement.title,
            announcementContent: announcement.content,
          }),
        ),
      );
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) sent += 1;
        else failed += 1;
      }
      if (i + BATCH_SIZE < recipients.length) {
        await new Promise((resolve) => setTimeout(resolve, BATCH_PAUSE_MS));
      }
    }
    logger.info(
      { announcementId: announcement.announcementId, sent, failed },
      'Announcement email fan-out finished',
    );
  }

  /** Pull a published announcement back to draft. Learners stop seeing it immediately. */
  async unpublish(actor: AdminActor, announcementId: number): Promise<AdminAnnouncementDto> {
    const existing = await this.deps.repo.findAnnouncement(announcementId);
    if (!existing) {
      throw new NotFoundError('Announcement not found.');
    }
    if (existing.isPublished) {
      await this.deps.repo.updateAnnouncement(announcementId, {
        isPublished: false,
        publishedAt: null,
      });
    }
    const updated = await this.deps.repo.findAnnouncement(announcementId);
    if (!updated) {
      throw new NotFoundError('Announcement not found.');
    }
    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.UNPUBLISH_ANNOUNCEMENT,
      targetType: 'announcement',
      targetId: announcementId,
      changes: { title: existing.title, published: false },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
    return toDto(updated);
  }

  /** Permanently delete an announcement and its read receipts. */
  async remove(actor: AdminActor, announcementId: number): Promise<void> {
    const existing = await this.deps.repo.findAnnouncement(announcementId);
    if (!existing) {
      throw new NotFoundError('Announcement not found.');
    }
    await this.deps.repo.deleteAnnouncement(announcementId);
    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.DELETE_ANNOUNCEMENT,
      targetType: 'announcement',
      targetId: announcementId,
      changes: { title: existing.title, wasPublished: existing.isPublished },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
  }

  /** Admin listing surface (draft + published + expired rows). */
  async list(): Promise<AdminAnnouncementDto[]> {
    const rows = await this.deps.repo.listAnnouncements();
    return rows.map(toDto);
  }

  /** Paged admin listing, newest first. */
  async listPage(page: number, pageSize: number): Promise<AdminAnnouncementPageDto> {
    const { rows, total } = await this.deps.repo.listAnnouncementsPage(
      pageSize,
      (page - 1) * pageSize,
    );
    return {
      data: rows.map(toDto),
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    };
  }
}

export const adminAnnouncementService = new AdminAnnouncementService();
