import { BadRequestError, ConflictError, NotFoundError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import type { ICommunityRepository } from '../repositories/community.repository';
import { communityRepository } from '../repositories/community.repository';
import { APPEAL_REASON } from './admin-moderation.service';

export type AppealTargetType = 'comment' | 'review';

export interface AppealEligibilityDto {
  /** `eligible`: can appeal now. `pending`: an appeal is waiting. `declined`: already appealed once. */
  state: 'eligible' | 'pending' | 'declined' | 'not_removed';
  label: string;
  excerpt: string | null;
}

/**
 * Appeals (OPS: moderation). An appeal is a report row with reason "appeal", filed by the author of
 * content that moderation removed. Moderators see it in the same queue; upholding it restores the
 * content. One appeal per removal: a declined appeal is final.
 */
export interface AppealServiceDeps {
  repo: Pick<
    ICommunityRepository,
    | 'findCommentById'
    | 'findReviewById'
    | 'hasResolvedReportOn'
    | 'findOpenAppeal'
    | 'findLatestAppeal'
    | 'insertReport'
  >;
}

function defaultDeps(): AppealServiceDeps {
  return { repo: communityRepository };
}

const excerpt = (text: string | null | undefined): string | null =>
  text ? (text.length > 240 ? `${text.slice(0, 240)}…` : text) : null;

export class AppealService {
  constructor(private readonly deps: AppealServiceDeps = defaultDeps()) {}

  /** What the appeal page shows. Only ever describes the caller's own content. */
  async eligibility(
    userId: number,
    targetType: AppealTargetType,
    targetId: number,
  ): Promise<AppealEligibilityDto> {
    const own = await this.loadOwnRemoved(userId, targetType, targetId);
    if (!own.removed) {
      return { state: 'not_removed', label: own.label, excerpt: own.excerpt };
    }
    if (await this.deps.repo.findOpenAppeal(userId, targetType, targetId)) {
      return { state: 'pending', label: own.label, excerpt: own.excerpt };
    }
    const latest = await this.deps.repo.findLatestAppeal(userId, targetType, targetId);
    if (latest?.status === 'dismissed') {
      return { state: 'declined', label: own.label, excerpt: own.excerpt };
    }
    return { state: 'eligible', label: own.label, excerpt: own.excerpt };
  }

  async create(
    userId: number,
    input: { targetType: AppealTargetType; targetId: number; message: string },
  ): Promise<{ reportId: number }> {
    const state = await this.eligibility(userId, input.targetType, input.targetId);
    if (state.state === 'not_removed') {
      throw new BadRequestError('This content is not removed, so there is nothing to appeal.');
    }
    if (state.state === 'pending') {
      throw new ConflictError('You already have an appeal waiting for this content.');
    }
    if (state.state === 'declined') {
      throw new ConflictError('This removal was already appealed and the decision stands.');
    }
    const reportId = await this.deps.repo.insertReport({
      reporterUserId: userId,
      reportedUserId: null,
      targetType: input.targetType,
      targetId: input.targetId,
      reportReason: APPEAL_REASON,
      description: input.message,
    });
    logger.info({ reportId, userId, targetType: input.targetType }, 'Moderation appeal filed');
    return { reportId };
  }

  /** Loads the caller's own item; anything else looks like it does not exist. */
  private async loadOwnRemoved(userId: number, targetType: AppealTargetType, targetId: number) {
    if (targetType === 'comment') {
      const comment = await this.deps.repo.findCommentById(targetId);
      if (!comment || comment.userId !== userId) throw new NotFoundError('Content not found.');
      return { label: 'Comment', excerpt: excerpt(comment.content), removed: comment.isHidden };
    }
    const review = await this.deps.repo.findReviewById(targetId);
    if (!review || review.userId !== userId) throw new NotFoundError('Content not found.');
    const removed =
      !review.isApproved && (await this.deps.repo.hasResolvedReportOn('review', targetId));
    return {
      label: 'Review',
      excerpt: excerpt([review.title, review.content].filter(Boolean).join(': ')),
      removed,
    };
  }
}

export const appealService = new AppealService();
