import { describe, expect, it, vi } from 'vitest';
import { AppealService } from '../../../src/features/community/services/appeal.service';

function setup(
  o: {
    comment?: Record<string, unknown> | null;
    review?: Record<string, unknown> | null;
    resolved?: boolean;
    open?: boolean;
    latest?: string;
  } = {},
) {
  const repo = {
    findCommentById: vi.fn(async () =>
      o.comment === null
        ? undefined
        : { commentId: 5, userId: 30, content: 'hello', isHidden: true, ...o.comment },
    ),
    findReviewById: vi.fn(async () =>
      o.review === null
        ? undefined
        : { reviewId: 6, userId: 30, title: 'T', content: 'C', isApproved: false, ...o.review },
    ),
    hasResolvedReportOn: vi.fn(async () => o.resolved ?? true),
    findOpenAppeal: vi.fn(async () => (o.open ? { reportId: 1, status: 'pending' } : undefined)),
    findLatestAppeal: vi.fn(async () => (o.latest ? { reportId: 1, status: o.latest } : undefined)),
    insertReport: vi.fn(async () => 77),
  };
  return { service: new AppealService({ repo } as never), repo };
}

describe('AppealService', () => {
  it('lets the author appeal a hidden comment and files it as an "appeal" report', async () => {
    const { service, repo } = setup();
    expect((await service.eligibility(30, 'comment', 5)).state).toBe('eligible');
    const result = await service.create(30, {
      targetType: 'comment',
      targetId: 5,
      message: 'It was a joke.',
    });
    expect(result.reportId).toBe(77);
    expect(repo.insertReport).toHaveBeenCalledWith(
      expect.objectContaining({
        reporterUserId: 30,
        targetType: 'comment',
        reportReason: 'appeal',
      }),
    );
  });

  it("someone else's content looks like it does not exist", async () => {
    const { service } = setup();
    await expect(service.eligibility(99, 'comment', 5)).rejects.toThrow(/not found/i);
  });

  it('a visible comment cannot be appealed', async () => {
    const { service } = setup({ comment: { isHidden: false } });
    expect((await service.eligibility(30, 'comment', 5)).state).toBe('not_removed');
    await expect(
      service.create(30, { targetType: 'comment', targetId: 5, message: 'Please restore this.' }),
    ).rejects.toThrow(/nothing to appeal/);
  });

  it('a review only counts as removed after a report was resolved against it', async () => {
    expect((await setup({ resolved: false }).service.eligibility(30, 'review', 6)).state).toBe(
      'not_removed',
    );
    expect((await setup({ resolved: true }).service.eligibility(30, 'review', 6)).state).toBe(
      'eligible',
    );
  });

  it('one open appeal at a time, and a declined appeal is final', async () => {
    const pending = setup({ open: true });
    await expect(
      pending.service.create(30, {
        targetType: 'comment',
        targetId: 5,
        message: 'Please restore this.',
      }),
    ).rejects.toThrow(/already have an appeal/);
    const declined = setup({ latest: 'dismissed' });
    expect((await declined.service.eligibility(30, 'comment', 5)).state).toBe('declined');
    await expect(
      declined.service.create(30, {
        targetType: 'comment',
        targetId: 5,
        message: 'Please restore this.',
      }),
    ).rejects.toThrow(/decision stands/);
  });
});
