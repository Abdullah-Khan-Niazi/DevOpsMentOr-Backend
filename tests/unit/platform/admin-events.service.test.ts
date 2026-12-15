import { describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '../../../src/shared/errors';
import {
  AdminEventService,
  type AdminEventServiceDeps,
} from '../../../src/features/operations/services/admin-event.service';

const now = new Date('2026-08-16T10:00:00Z');

function eventRow(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 1,
    title: 'Intro to Docker',
    description: null,
    location: null,
    eventType: 'webinar' as const,
    startTime: now,
    endTime: null,
    timezone: null,
    maxAttendees: 50,
    isFree: true,
    price: '0.00',
    registrationDeadline: null,
    bannerUrl: null,
    isActive: true,
    createdBy: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeDeps(repo: Partial<AdminEventServiceDeps['repo']> = {}) {
  const deps = {
    repo: {
      insertEvent: vi.fn(),
      findEventById: vi.fn(),
      updateEvent: vi.fn(),
      listAttendees: vi.fn(),
      countAttendees: vi.fn(),
      countRegistrationsByStatus: vi.fn(),
      listAdminEvents: vi.fn().mockResolvedValue([]),
      countAdminEvents: vi.fn().mockResolvedValue(0),
      countRegistrationsByEventIds: vi.fn().mockResolvedValue([]),
      deleteEvent: vi.fn(),
      ...repo,
    },
    audit: { record: vi.fn() },
  };
  return deps as typeof deps & AdminEventServiceDeps;
}

const actor = { userId: 9, ipAddress: '127.0.0.1', userAgent: 'vitest' };

describe('AdminEventService.list', () => {
  it('passes the filter through and pages with skip/take', async () => {
    const deps = makeDeps({ countAdminEvents: vi.fn().mockResolvedValue(45) });
    const service = new AdminEventService(deps);
    const filter = { when: 'upcoming' as const, eventType: 'workshop' as const, search: 'k8s' };

    const result = await service.list(filter, 3, 20);

    expect(deps.repo.listAdminEvents).toHaveBeenCalledWith(filter, 40, 20);
    expect(deps.repo.countAdminEvents).toHaveBeenCalledWith(filter);
    expect(result).toMatchObject({ total: 45, page: 3, pageSize: 20, totalPages: 3 });
  });

  it('aggregates registration counts per event in one grouped query', async () => {
    const deps = makeDeps({
      listAdminEvents: vi
        .fn()
        .mockResolvedValue([eventRow({ eventId: 1 }), eventRow({ eventId: 2, isActive: false })]),
      countAdminEvents: vi.fn().mockResolvedValue(2),
      countRegistrationsByEventIds: vi.fn().mockResolvedValue([
        { eventId: 1, status: 'registered', value: 4 },
        { eventId: 1, status: 'attended', value: 2 },
        { eventId: 1, status: 'waitlisted', value: 3 },
        { eventId: 1, status: 'cancelled', value: 5 },
        { eventId: 2, status: 'waitlisted', value: 1 },
      ]),
    });
    const service = new AdminEventService(deps);

    const result = await service.list({ when: 'all' }, 1, 20);

    expect(deps.repo.countRegistrationsByEventIds).toHaveBeenCalledTimes(1);
    expect(deps.repo.countRegistrationsByEventIds).toHaveBeenCalledWith([1, 2]);
    expect(deps.repo.countRegistrationsByStatus).not.toHaveBeenCalled();
    expect(result.data[0]).toMatchObject({ eventId: 1, registeredCount: 6, waitlistedCount: 3 });
    expect(result.data[1]).toMatchObject({
      eventId: 2,
      isActive: false,
      registeredCount: 0,
      waitlistedCount: 1,
    });
    expect(result.data[0].startTime).toBe(now.toISOString());
  });

  it('returns an empty page with one total page', async () => {
    const service = new AdminEventService(makeDeps());
    const result = await service.list({ when: 'past' }, 1, 20);
    expect(result).toEqual({ data: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
  });
});

describe('AdminEventService.remove', () => {
  it('deletes the event and writes an audit row', async () => {
    const deps = makeDeps({ findEventById: vi.fn().mockResolvedValue(eventRow({ eventId: 5 })) });
    const service = new AdminEventService(deps);

    await service.remove(actor, 5);

    expect(deps.repo.deleteEvent).toHaveBeenCalledWith(5);
    expect(deps.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        adminUserId: 9,
        action: 'delete_event',
        targetType: 'event',
        targetId: 5,
      }),
    );
  });

  it('throws NotFoundError for an unknown event and deletes nothing', async () => {
    const deps = makeDeps({ findEventById: vi.fn().mockResolvedValue(undefined) });
    const service = new AdminEventService(deps);

    await expect(service.remove(actor, 404)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.repo.deleteEvent).not.toHaveBeenCalled();
    expect(deps.audit.record).not.toHaveBeenCalled();
  });
});

describe('AdminEventService schedule rules', () => {
  const base = {
    title: 'Workshop',
    description: null,
    location: null,
    eventType: 'workshop' as const,
    timezone: null,
    maxAttendees: 10,
    isFree: true,
    price: 0,
    bannerUrl: null,
    isActive: true,
  };

  it('rejects an update that moves the end before the existing start', async () => {
    const deps = makeDeps({
      findEventById: vi.fn().mockResolvedValue(eventRow({ endTime: null })),
    });
    const service = new AdminEventService(deps);

    await expect(
      service.update(actor, 1, { endTime: new Date('2026-08-16T09:00:00Z') }),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(deps.repo.updateEvent).not.toHaveBeenCalled();
  });

  it('rejects a registration deadline after the event has started', async () => {
    const deps = makeDeps();
    const service = new AdminEventService(deps);

    await expect(
      service.create(actor, {
        ...base,
        startTime: new Date('2026-09-01T10:00:00Z'),
        endTime: new Date('2026-09-01T12:00:00Z'),
        registrationDeadline: new Date('2026-09-02T10:00:00Z'),
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(deps.repo.insertEvent).not.toHaveBeenCalled();
  });

  it('accepts a consistent schedule', async () => {
    const deps = makeDeps({
      insertEvent: vi.fn().mockResolvedValue(5),
      findEventById: vi.fn().mockResolvedValue(eventRow({ eventId: 5 })),
    });
    const service = new AdminEventService(deps);

    await service.create(actor, {
      ...base,
      startTime: new Date('2026-09-01T10:00:00Z'),
      endTime: new Date('2026-09-01T12:00:00Z'),
      registrationDeadline: new Date('2026-08-31T10:00:00Z'),
    });
    expect(deps.repo.insertEvent).toHaveBeenCalled();
  });
});
