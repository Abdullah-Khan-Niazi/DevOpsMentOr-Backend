import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAnnouncementService } from '../../../src/features/notifications/services/admin-announcement.service';
import { env } from '../../../src/app/config';

const actor = { userId: 1, ipAddress: null, userAgent: null };

function setup(opts: { published?: boolean; emailed?: boolean } = {}) {
  const row = {
    announcementId: 4,
    title: 'Maintenance Sunday',
    content: 'Labs are down 02:00-03:00 UTC.',
    announcementType: 'maintenance' as const,
    priority: 'high' as const,
    isPublished: opts.published ?? false,
    publishedAt: null,
    expiresAt: null,
    createdBy: 1,
    createdAt: new Date('2026-12-01'),
    updatedAt: new Date('2026-12-01'),
  };
  const repo = {
    findAnnouncement: vi.fn(async () => row),
    updateAnnouncement: vi.fn(async () => undefined),
    listAnnouncementEmailRecipients: vi.fn(async (after: number) =>
      after === 0
        ? [
            { userId: 10, email: 'a@x.test', fullName: 'A' },
            { userId: 11, email: 'b@x.test', fullName: null },
          ]
        : [],
    ),
    wasAnnouncementEmailed: vi.fn(async () => opts.emailed ?? false),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const email = { dispatch: vi.fn(async () => true) };
  const findActorEmail = vi.fn(async () => ({ email: 'admin@x.test', fullName: 'Admin' }));
  const service = new AdminAnnouncementService({ repo, audit, email, findActorEmail } as never);
  return { service, repo, audit, email, findActorEmail };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('announcement email on publish', () => {
  const original = env.NODE_ENV;
  afterEach(() => {
    (env as { NODE_ENV: string }).NODE_ENV = original;
  });

  it('does not email unless asked', async () => {
    const { service, email, audit } = setup();
    const result = await service.publish(actor, 4);
    await flush();
    expect(email.dispatch).not.toHaveBeenCalled();
    expect(result.emailRecipients).toBeNull();
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it('outside production only the acting admin is emailed', async () => {
    (env as { NODE_ENV: string }).NODE_ENV = 'development';
    const { service, email, repo } = setup();
    const result = await service.publish(actor, 4, { sendEmail: true });
    await flush();
    expect(result.emailRecipients).toBe(1);
    expect(repo.listAnnouncementEmailRecipients).not.toHaveBeenCalled();
    expect(email.dispatch).toHaveBeenCalledTimes(1);
    expect(email.dispatch).toHaveBeenCalledWith('announcement_notice', 'admin@x.test', 'Admin', {
      announcementTitle: 'Maintenance Sunday',
      announcementContent: 'Labs are down 02:00-03:00 UTC.',
    });
  });

  it('in production every opted-in recipient is emailed and the count is audited', async () => {
    (env as { NODE_ENV: string }).NODE_ENV = 'production';
    const { service, email, audit } = setup();
    const result = await service.publish(actor, 4, { sendEmail: true });
    await flush();
    expect(result.emailRecipients).toBe(2);
    expect(email.dispatch.mock.calls.map((c) => c[1])).toEqual(['a@x.test', 'b@x.test']);
    const actions = audit.record.mock.calls.map((c) => (c[0] as { action: string }).action);
    expect(actions).toContain('email_announcement');
    expect(audit.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ changes: expect.objectContaining({ emailRecipients: 2 }) }),
    );
  });

  it('never emails twice, even after an unpublish and republish', async () => {
    const { service, email } = setup({ emailed: true });
    await expect(service.publish(actor, 4, { sendEmail: true })).rejects.toThrow(/already emailed/);
    await flush();
    expect(email.dispatch).not.toHaveBeenCalled();
  });

  it('publishing an already published announcement sends nothing', async () => {
    const { service, email } = setup({ published: true });
    const result = await service.publish(actor, 4, { sendEmail: true });
    await flush();
    expect(result.emailRecipients).toBeNull();
    expect(email.dispatch).not.toHaveBeenCalled();
  });
});
