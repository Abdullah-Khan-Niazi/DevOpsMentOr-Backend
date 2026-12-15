import { AUDIT_ACTIONS } from '../../../shared/constants';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import type {
  AdminReportDto,
  CommentDto,
  ModerationQueueSummary,
  ReviewDto,
} from '../dto/community.dto';
import type { ICommunityRepository } from '../repositories/community.repository';
import { communityRepository, type ModerationScope } from '../repositories/community.repository';

/** Reason stored on a report row that is an author's appeal against a removal. */
export const APPEAL_REASON = 'appeal';
import type { AuditLogService } from '../../../features/admin/services/audit-log.service';
import { auditLogService } from '../../../features/admin/services/audit-log.service';
import type { NotificationService } from '../../notifications/services/notification.service';
import { notificationService } from '../../notifications/services/notification.service';

/** Identity of the platform admin performing a moderation action. */
export interface AdminActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * F8 §07 content moderation (OPS-27..34), behind
 * `platform.content.moderate`. Every mutation writes an audit row.
 *
 * Review approval denormalizes the average rating into
 * `academy_courses.average_rating`/`total_ratings` (AC-04). The `labs`
 * table has no rating column in the authoritative schema (devops_db.sql),
 * so lab approval recomputes the average and logs a skip instead of
 * writing a non-existent column (documented drift decision).
 */
export interface AdminModerationServiceDeps {
  repo: Pick<
    ICommunityRepository,
    | 'listAllReviews'
    | 'countAllReviews'
    | 'findReviewById'
    | 'isReportInScope'
    | 'setReviewApproved'
    | 'deleteReview'
    | 'computeTargetRating'
    | 'updateCourseRating'
    | 'listAllComments'
    | 'countAllComments'
    | 'findCommentById'
    | 'setCommentHidden'
    | 'setCommentPinned'
    | 'listReports'
    | 'countReports'
    | 'countReportsByStatus'
    | 'findReportById'
    | 'setReportStatus'
    | 'describeReportTarget'
  >;
  audit: Pick<AuditLogService, 'record'>;
  notify: Pick<NotificationService, 'dispatch'>;
}

function defaultDeps(): AdminModerationServiceDeps {
  return { repo: communityRepository, audit: auditLogService, notify: notificationService };
}

export class AdminModerationService {
  constructor(private readonly deps: AdminModerationServiceDeps = defaultDeps()) {}

  /** OPS-27: all reviews (pending + approved), with pagination. */
  async listReviews(
    status: 'all' | 'pending' | 'approved',
    page: number,
    limit: number,
  ): Promise<{ data: ReviewDto[]; total: number; page: number }> {
    const [rows, total] = await Promise.all([
      this.deps.repo.listAllReviews(status, (page - 1) * limit, limit),
      this.deps.repo.countAllReviews(status),
    ]);

    const data = rows.map((row) => ({
      reviewId: row.reviewId,
      targetType: row.targetType as 'course' | 'lab',
      targetId: row.targetId,
      rating: row.rating,
      title: row.title,
      content: row.content,
      isApproved: row.isApproved,
      helpfulCount: row.helpfulCount,
      createdAt: row.createdAt.toISOString(),
      author: { userId: row.userId, fullName: row.authorFullName, avatarUrl: row.authorAvatarUrl },
    }));

    return { data, total, page };
  }

  /** Admin comment list (additive surface for OPS-30/31 pin/hide actions). */
  async listComments(
    page: number,
    limit: number,
  ): Promise<{ data: CommentDto[]; total: number; page: number }> {
    const [rows, total] = await Promise.all([
      this.deps.repo.listAllComments((page - 1) * limit, limit),
      this.deps.repo.countAllComments(),
    ]);

    const data = rows.map((row) => ({
      commentId: row.commentId,
      parentCommentId: row.parentCommentId,
      targetType: row.targetType as 'course' | 'lab' | 'news',
      targetId: row.targetId,
      content: row.content,
      isPinned: row.isPinned,
      isHidden: row.isHidden,
      likesCount: row.likesCount,
      createdAt: row.createdAt.toISOString(),
      author: { userId: row.userId, fullName: row.authorFullName, avatarUrl: row.authorAvatarUrl },
    }));

    return { data, total, page };
  }

  /** OPS-28: approve a review and denormalize the target average rating. */ async approveReview(
    actor: AdminActor,
    reviewId: number,
  ): Promise<ReviewDto> {
    const review = await this.deps.repo.findReviewById(reviewId);
    if (!review) {
      throw new NotFoundError('Review not found.');
    }

    if (!review.isApproved) {
      await this.deps.repo.setReviewApproved(reviewId, true);
      await this.recalculateTargetRating(review.targetType as 'course' | 'lab', review.targetId);
    }

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.APPROVE_REVIEW,
      targetType: 'review',
      targetId: reviewId,
      changes: { isApproved: true },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return {
      reviewId: review.reviewId,
      targetType: review.targetType as 'course' | 'lab',
      targetId: review.targetId,
      rating: review.rating,
      title: review.title,
      content: review.content,
      isApproved: true,
      helpfulCount: review.helpfulCount,
      createdAt: review.createdAt.toISOString(),
      author: {
        userId: review.userId,
        fullName: review.authorFullName,
        avatarUrl: review.authorAvatarUrl,
      },
    };
  }

  /** OPS-29: delete a review from the platform. */
  async deleteReview(actor: AdminActor, reviewId: number): Promise<void> {
    const review = await this.deps.repo.findReviewById(reviewId);
    if (!review) {
      throw new NotFoundError('Review not found.');
    }

    await this.deps.repo.deleteReview(reviewId);
    await this.recalculateTargetRating(review.targetType as 'course' | 'lab', review.targetId);

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.DELETE_REVIEW,
      targetType: 'review',
      targetId: reviewId,
      changes: { deleted: true },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
  }

  /** OPS-30: pin (or unpin) a comment. */
  async pinComment(
    actor: AdminActor,
    commentId: number,
  ): Promise<{ commentId: number; isPinned: boolean }> {
    const comment = await this.deps.repo.findCommentById(commentId);
    if (!comment) {
      throw new NotFoundError('Comment not found.');
    }

    const isPinned = !comment.isPinned;
    await this.deps.repo.setCommentPinned(commentId, isPinned);

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.PIN_COMMENT,
      targetType: 'comment',
      targetId: commentId,
      changes: { isPinned },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { commentId, isPinned };
  }

  /** OPS-31: hide (or unhide) a comment; hidden rows leave public lists. */
  async hideComment(
    actor: AdminActor,
    commentId: number,
  ): Promise<{ commentId: number; isHidden: boolean }> {
    const comment = await this.deps.repo.findCommentById(commentId);
    if (!comment) {
      throw new NotFoundError('Comment not found.');
    }

    const isHidden = !comment.isHidden;
    await this.deps.repo.setCommentHidden(commentId, isHidden);

    await this.deps.audit.record({
      adminUserId: actor.userId,
      action: AUDIT_ACTIONS.HIDE_COMMENT,
      targetType: 'comment',
      targetId: commentId,
      changes: { isHidden },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });

    return { commentId, isHidden };
  }

  /** OPS-32: moderation queue with an optional status filter. */
  async listQueue(
    status: 'pending' | 'reviewing' | 'resolved' | 'dismissed' | undefined,
    page: number,
    limit: number,
    scope?: ModerationScope,
  ): Promise<{
    data: AdminReportDto[];
    total: number;
    page: number;
    summary: ModerationQueueSummary;
  }> {
    const [rows, total, summaryRows] = await Promise.all([
      this.deps.repo.listReports(status, (page - 1) * limit, limit, scope),
      this.deps.repo.countReports(status, scope),
      this.deps.repo.countReportsByStatus(scope),
    ]);

    const summary = {
      pending: 0,
      reviewing: 0,
      resolved: 0,
      dismissed: 0,
    } satisfies ModerationQueueSummary;
    for (const row of summaryRows) {
      summary[row.status] = row.value;
    }

    const targets = await Promise.all(
      rows.map((row) => this.deps.repo.describeReportTarget(row.targetType, row.targetId)),
    );
    const data = rows.map((row, index) => ({
      reportId: row.reportId,
      targetType: row.targetType as AdminReportDto['targetType'],
      targetId: row.targetId,
      reportReason: row.reportReason,
      description: row.description,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      reporter: { userId: row.reporterUserId, fullName: row.reporterFullName },
      target: targets[index] ?? null,
    }));

    return { data, total, page, summary };
  }

  /** Claim a pending report: it moves to "reviewing" so two moderators do not work the same one. */
  async startReview(
    actor: AdminActor,
    reportId: number,
    scope?: ModerationScope,
  ): Promise<AdminReportDto> {
    const report = await this.requireOpenReport(reportId, scope);
    if (report.status === 'pending') {
      await this.deps.repo.setReportStatus(reportId, 'reviewing', actor.userId);
      await this.audit(actor, AUDIT_ACTIONS.REVIEW_REPORT, reportId, { status: 'reviewing' });
    }
    return this.toReportDto(report, 'reviewing', null);
  }

  /**
   * OPS-33: resolve a report.
   *
   * - A normal report: with `removeContent` the reported comment is hidden, or the reported review is
   *   taken off the platform (kept, not deleted, so an appeal can bring it back). The author and the
   *   reporter are told.
   * - An appeal (reason "appeal"): resolving it upholds the appeal and restores the content.
   * - Scoped moderators (org admin, professor) can only hide comments; reviews are platform-wide.
   */
  async resolveReport(
    actor: AdminActor,
    reportId: number,
    removeContent = false,
    scope?: ModerationScope,
  ): Promise<AdminReportDto> {
    const report = await this.requireOpenReport(reportId, scope);
    const target = await this.deps.repo.describeReportTarget(report.targetType, report.targetId);

    if (report.reportReason === APPEAL_REASON) {
      await this.restoreContent(report.targetType, report.targetId);
      await this.deps.repo.setReportStatus(reportId, 'resolved', actor.userId);
      await this.audit(actor, AUDIT_ACTIONS.RESOLVE_REPORT, reportId, {
        status: 'resolved',
        appealUpheld: true,
      });
      await this.tell(
        report.reporterUserId,
        'Your appeal was accepted',
        `A moderator reviewed your appeal and restored your ${report.targetType}.`,
      );
      return this.toReportDto(report, 'resolved', target ? { ...target, gone: false } : target);
    }

    let removed = false;
    if (removeContent) {
      if (!target?.removable) {
        throw new BadRequestError(
          `A reported ${report.targetType} has no content to remove. Resolve it without removing anything.`,
        );
      }
      if (scope && report.targetType !== 'comment') {
        throw new ForbiddenError('Only platform moderators can remove this kind of content.');
      }
      if (report.targetType === 'comment') {
        await this.deps.repo.setCommentHidden(report.targetId, true);
        removed = true;
      } else if (report.targetType === 'review') {
        const review = await this.deps.repo.findReviewById(report.targetId);
        if (review) {
          await this.deps.repo.setReviewApproved(review.reviewId, false);
          await this.recalculateTargetRating(
            review.targetType as 'course' | 'lab',
            review.targetId,
          );
          removed = true;
        }
      }
    }

    await this.deps.repo.setReportStatus(reportId, 'resolved', actor.userId);
    await this.audit(actor, AUDIT_ACTIONS.RESOLVE_REPORT, reportId, {
      status: 'resolved',
      contentRemoved: removed,
      scope: scope?.kind ?? 'platform',
    });

    await this.tell(
      report.reporterUserId,
      'Your report was reviewed',
      removed
        ? `A moderator reviewed your report (${report.reportReason}) and removed the ${report.targetType}. Thank you for helping keep the community useful.`
        : `A moderator reviewed your report (${report.reportReason}) and closed it without removing anything.`,
    );
    if (removed && target?.authorUserId) {
      await this.tell(
        target.authorUserId,
        `Your ${report.targetType} was removed`,
        `A moderator removed your ${report.targetType} after a report for "${report.reportReason}". If you think this was a mistake you can appeal.`,
        `/appeal/${report.targetType}/${report.targetId}`,
      );
    }

    return this.toReportDto(
      report,
      'resolved',
      removed && target ? { ...target, gone: true } : target,
    );
  }

  /** OPS-34: dismiss a report; nothing happens to the content and the reporter is told. */
  async dismissReport(
    actor: AdminActor,
    reportId: number,
    scope?: ModerationScope,
  ): Promise<AdminReportDto> {
    const report = await this.requireOpenReport(reportId, scope);
    await this.deps.repo.setReportStatus(reportId, 'dismissed', actor.userId);
    await this.audit(actor, AUDIT_ACTIONS.DISMISS_REPORT, reportId, {
      status: 'dismissed',
      scope: scope?.kind ?? 'platform',
    });
    if (report.reportReason === APPEAL_REASON) {
      await this.tell(
        report.reporterUserId,
        'Your appeal was not accepted',
        `A moderator reviewed your appeal and kept the ${report.targetType} removed.`,
      );
    } else {
      await this.tell(
        report.reporterUserId,
        'Your report was reviewed',
        `A moderator reviewed your report (${report.reportReason}) and found nothing that breaks the community rules.`,
      );
    }
    return this.toReportDto(report, 'dismissed', null);
  }

  private async restoreContent(targetType: string, targetId: number): Promise<void> {
    if (targetType === 'comment') {
      await this.deps.repo.setCommentHidden(targetId, false);
    } else if (targetType === 'review') {
      const review = await this.deps.repo.findReviewById(targetId);
      if (review) {
        await this.deps.repo.setReviewApproved(review.reviewId, true);
        await this.recalculateTargetRating(review.targetType as 'course' | 'lab', review.targetId);
      }
    }
  }

  private async requireOpenReport(reportId: number, scope?: ModerationScope) {
    const report = await this.deps.repo.findReportById(reportId);
    // Out-of-scope reports look exactly like missing ones.
    if (!report || (scope && !(await this.deps.repo.isReportInScope(reportId, scope)))) {
      throw new NotFoundError('Report not found.');
    }
    if (report.status === 'resolved' || report.status === 'dismissed') {
      throw new BadRequestError(`This report is already ${report.status}.`);
    }
    return report;
  }

  private async audit(
    actor: AdminActor,
    action: string,
    reportId: number,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.audit.record({
      adminUserId: actor.userId,
      action,
      targetType: 'report',
      targetId: reportId,
      changes,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    });
  }

  /** Notification failures never undo a moderation decision. */
  private async tell(
    userId: number,
    title: string,
    message: string,
    linkUrl?: string,
  ): Promise<void> {
    try {
      await this.deps.notify.dispatch({ userId, type: 'system', title, message, linkUrl });
    } catch (error) {
      logger.warn({ userId, err: error }, 'Moderation notification failed');
    }
  }

  private toReportDto(
    report: NonNullable<Awaited<ReturnType<ICommunityRepository['findReportById']>>>,
    status: AdminReportDto['status'],
    target: AdminReportDto['target'],
  ): AdminReportDto {
    return {
      reportId: report.reportId,
      targetType: report.targetType as AdminReportDto['targetType'],
      targetId: report.targetId,
      reportReason: report.reportReason,
      description: report.description,
      status,
      createdAt: report.createdAt.toISOString(),
      resolvedAt: status === 'reviewing' ? null : new Date().toISOString(),
      reporter: { userId: report.reporterUserId, fullName: report.reporterFullName },
      target,
    };
  }

  private async recalculateTargetRating(
    targetType: 'course' | 'lab',
    targetId: number,
  ): Promise<void> {
    const { average, total } = await this.deps.repo.computeTargetRating(targetType, targetId);

    if (targetType === 'course') {
      await this.deps.repo.updateCourseRating(targetId, average, total);
      return;
    }

    // The `labs` table has no rating column in the authoritative schema
    // (devops_db.sql); the recomputed average is logged instead (documented
    // drift decision, contract line 373).
    logger.info(
      { labId: targetId, average, total },
      'Lab rating recomputed; labs.user_rating column unavailable in schema - update skipped',
    );
  }
}

export const adminModerationService = new AdminModerationService();
