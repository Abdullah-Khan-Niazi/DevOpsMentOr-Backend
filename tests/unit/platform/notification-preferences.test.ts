import { describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_PREFERENCE_TYPES,
  NotificationService,
} from '../../../src/features/notifications/services/notification.service';

/** WB-2: a user with no stored preference rows must still get one default row per type. */
function serviceWith(rows: Array<Record<string, unknown>>) {
  const repo = { listPreferences: vi.fn().mockResolvedValue(rows) };
  return new NotificationService({
    repo: repo as never,
    email: { dispatch: vi.fn() } as never,
    recipients: { getRecipient: vi.fn() },
  });
}

describe('NotificationService.getPreferences', () => {
  it('returns every type with all channels enabled when nothing is stored', async () => {
    const result = (await serviceWith([]).getPreferences(7)) as Array<Record<string, unknown>>;
    expect(result.map((row) => row.type)).toEqual([...NOTIFICATION_PREFERENCE_TYPES]);
    expect(
      result.every(
        (row) => row.userId === 7 && row.emailEnabled && row.pushEnabled && row.inAppEnabled,
      ),
    ).toBe(true);
  });

  it('keeps the stored channels of configured types and defaults the rest', async () => {
    const result = (await serviceWith([
      { userId: 7, type: 'badge', emailEnabled: false, pushEnabled: true, inAppEnabled: false },
    ]).getPreferences(7)) as Array<Record<string, unknown>>;
    expect(result).toHaveLength(NOTIFICATION_PREFERENCE_TYPES.length);
    expect(result.find((row) => row.type === 'badge')).toMatchObject({
      emailEnabled: false,
      pushEnabled: true,
      inAppEnabled: false,
    });
    expect(result.find((row) => row.type === 'system')).toMatchObject({ emailEnabled: true });
  });
});
