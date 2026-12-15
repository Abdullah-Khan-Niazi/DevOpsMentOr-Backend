import { describe, expect, it, vi } from 'vitest';
import { AdminModerationService } from '../../../src/features/community/services/admin-moderation.service';

const actor = { userId: 1, ipAddress: null, userAgent: null };

function setup(
  overrides: { report?: Record<string, unknown>; target?: Record<string, unknown> | null } = {},
) {
  const report = {
    reportId: 9,
    reporterUserId: 20,
    reportedUserId: null,
    targetType: 'comment',
    targetId: 5,
    reportReason: 'spam',
    description: null,
    status: 'pending',
    resolvedBy: null,
    resolvedAt: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    reporterFullName: 'Rae Reporter',
    ...overrides.report,
  };
  const target =
    overrides.target === undefined
      ? {
          label: 'Comment',
          excerpt: 'buy now',
          authorUserId: 30,
          authorName: 'Sam',
          removable: true,
          gone: false,
        }
      : overrides.target;
  const repo = {
    findReportById: vi.fn(async () => report),
    describeReportTarget: vi.fn(async () => target),
    setReportStatus: vi.fn(async () => undefined),
    setCommentHidden: vi.fn(async () => undefined),
    findReviewById: vi.fn(async () => ({ reviewId: 5, targetType: 'course', targetId: 2 })),
    deleteReview: vi.fn(async () => undefined),
    setReviewApproved: vi.fn(async () => undefined),
    isReportInScope: vi.fn(async () => true),
    computeTargetRating: vi.fn(async () => ({ average: 0, total: 0 })),
    updateCourseRating: vi.fn(async () => undefined),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const notify = { dispatch: vi.fn(async () => ({ inApp: true, email: false })) };
  const service = new AdminModerationService({ repo, audit, notify } as never);
  return { service, repo, audit, notify };
}

describe('AdminModerationService report workflow', () => {
  it('resolving with removal hides the comment and tells the reporter and the author', async () => {
    const { service, repo, notify, audit } = setup();
    const result = await service.resolveReport(actor, 9, true);

    expect(repo.setCommentHidden).toHaveBeenCalledWith(5, true);
    expect(repo.setReportStatus).toHaveBeenCalledWith(9, 'resolved', 1);
    expect(result.status).toBe('resolved');
    const told = notify.dispatch.mock.calls.map((c) => (c[0] as { userId: number }).userId);
    expect(told.sort()).toEqual([20, 30]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { status: 'resolved', contentRemoved: true, scope: 'platform' } }),
    );
  });

  it('resolving without removal leaves the content alone and only tells the reporter', async () => {
    const { service, repo, notify } = setup();
    await service.resolveReport(actor, 9, false);
    expect(repo.setCommentHidden).not.toHaveBeenCalled();
    expect(notify.dispatch).toHaveBeenCalledTimes(1);
  });

  it('removing a reported review takes it off the platform but keeps it, and recomputes the rating', async () => {
    const { service, repo } = setup({ report: { targetType: 'review' } });
    await service.resolveReport(actor, 9, true);
    expect(repo.deleteReview).not.toHaveBeenCalled();
    expect(repo.setReviewApproved).toHaveBeenCalledWith(5, false);
    expect(repo.updateCourseRating).toHaveBeenCalledWith(2, 0, 0);
  });

  it('the author is told how to appeal, with a link to the appeal page', async () => {
    const { service, notify } = setup();
    await service.resolveReport(actor, 9, true);
    expect(notify.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 30, linkUrl: '/appeal/comment/5' }),
    );
  });

  it('upholding an appeal restores a hidden comment and tells the author', async () => {
    const { service, repo, notify } = setup({
      report: { reportReason: 'appeal', reporterUserId: 30 },
    });
    await service.resolveReport(actor, 9);
    expect(repo.setCommentHidden).toHaveBeenCalledWith(5, false);
    expect(notify.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 30, title: 'Your appeal was accepted' }),
    );
  });

  it('upholding a review appeal approves it again and recomputes the rating', async () => {
    const { service, repo } = setup({
      report: { reportReason: 'appeal', targetType: 'review', reporterUserId: 30 },
    });
    await service.resolveReport(actor, 9);
    expect(repo.setReviewApproved).toHaveBeenCalledWith(5, true);
    expect(repo.updateCourseRating).toHaveBeenCalled();
  });

  it('rejecting an appeal changes nothing and tells the author', async () => {
    const { service, repo, notify } = setup({ report: { reportReason: 'appeal' } });
    await service.dismissReport(actor, 9);
    expect(repo.setCommentHidden).not.toHaveBeenCalled();
    expect(notify.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Your appeal was not accepted' }),
    );
  });

  it('a scoped moderator cannot see reports outside their scope', async () => {
    const { service, repo } = setup();
    repo.isReportInScope.mockResolvedValue(false);
    const scope = { kind: 'professor', professorUserId: 3 } as const;
    await expect(service.resolveReport(actor, 9, false, scope)).rejects.toThrow(/not found/i);
    await expect(service.dismissReport(actor, 9, scope)).rejects.toThrow(/not found/i);
    await expect(service.startReview(actor, 9, scope)).rejects.toThrow(/not found/i);
    expect(repo.setReportStatus).not.toHaveBeenCalled();
  });

  it('a scoped moderator can hide a comment but never remove a review', async () => {
    const scope = { kind: 'org_admin', organizationId: 7 } as const;
    const comment = setup();
    await comment.service.resolveReport(actor, 9, true, scope);
    expect(comment.repo.setCommentHidden).toHaveBeenCalledWith(5, true);

    const review = setup({ report: { targetType: 'review' } });
    await expect(review.service.resolveReport(actor, 9, true, scope)).rejects.toThrow(
      /platform moderators/,
    );
    expect(review.repo.setReviewApproved).not.toHaveBeenCalled();
  });

  it('refuses to remove content that does not exist as removable (course, user)', async () => {
    const { service, repo } = setup({
      report: { targetType: 'course' },
      target: {
        label: 'Course',
        excerpt: 'K8s',
        authorUserId: null,
        authorName: null,
        removable: false,
        gone: false,
      },
    });
    await expect(service.resolveReport(actor, 9, true)).rejects.toThrow(/no content to remove/);
    expect(repo.setReportStatus).not.toHaveBeenCalled();
  });

  it('dismiss notifies the reporter and changes nothing else', async () => {
    const { service, repo, notify } = setup();
    await service.dismissReport(actor, 9);
    expect(repo.setCommentHidden).not.toHaveBeenCalled();
    expect(repo.setReportStatus).toHaveBeenCalledWith(9, 'dismissed', 1);
    expect(notify.dispatch).toHaveBeenCalledTimes(1);
  });

  it('start review claims a pending report without closing it', async () => {
    const { service, repo } = setup();
    const result = await service.startReview(actor, 9);
    expect(repo.setReportStatus).toHaveBeenCalledWith(9, 'reviewing', 1);
    expect(result.status).toBe('reviewing');
    expect(result.resolvedAt).toBeNull();
  });

  it('a closed report cannot be resolved or dismissed again', async () => {
    const { service } = setup({ report: { status: 'resolved' } });
    await expect(service.resolveReport(actor, 9)).rejects.toThrow(/already resolved/);
    await expect(service.dismissReport(actor, 9)).rejects.toThrow(/already resolved/);
  });

  it('a failing notification never undoes the decision', async () => {
    const { service, notify, repo } = setup();
    notify.dispatch.mockRejectedValue(new Error('down'));
    await expect(service.dismissReport(actor, 9)).resolves.toMatchObject({ status: 'dismissed' });
    expect(repo.setReportStatus).toHaveBeenCalled();
  });
});
