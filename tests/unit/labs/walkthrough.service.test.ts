import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, NotFoundError } from '../../../src/shared/errors';
import { WalkthroughService, type WalkthroughServiceDeps } from '../../../src/features/labs/services/WalkthroughService';

const MARKDOWN = '# Walkthrough\n\nRun `systemctl status nginx`.';

function labRow(overrides: Record<string, unknown> = {}) {
  return { labId: 1, isActive: true, ...overrides };
}

function makeService(overrides: {
  lab?: unknown;
  access?: () => Promise<void>;
  markdown?: string | null | (() => Promise<string | null>);
} = {}) {
  const repo = {
    findLabById: vi.fn(async () => (overrides.lab === undefined ? labRow() : overrides.lab)),
  };
  const entitlement = {
    assertLabAccess: vi.fn(overrides.access ?? (async () => undefined)),
  };
  const markdown = 'markdown' in overrides ? overrides.markdown : MARKDOWN;
  const findWalkthroughMd = vi.fn(typeof markdown === 'function' ? markdown : async () => markdown ?? null);
  const service = new WalkthroughService({
    repo, entitlement, findWalkthroughMd,
  } as unknown as WalkthroughServiceDeps);
  return { service, repo, entitlement, findWalkthroughMd };
}

describe('WalkthroughService.getWalkthrough (labs.walkthrough_md)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the walkthrough stored on the lab', async () => {
    const { service, entitlement, findWalkthroughMd } = makeService();

    await expect(service.getWalkthrough(7, 1)).resolves.toEqual({ labId: 1, markdown: MARKDOWN });
    expect(entitlement.assertLabAccess).toHaveBeenCalledWith(7, 1);
    expect(findWalkthroughMd).toHaveBeenCalledWith(1);
  });

  it('throws 404 WALKTHROUGH_NOT_FOUND when the stored walkthrough is null or blank', async () => {
    for (const markdown of [null, '', '   \n']) {
      const { service } = makeService({ markdown });
      await expect(service.getWalkthrough(7, 1)).rejects.toMatchObject({
        statusCode: 404,
        errors: [{ code: 'WALKTHROUGH_NOT_FOUND' }],
      });
    }
  });

  it('throws 404 LAB_NOT_FOUND for an inactive lab without touching entitlement or the walkthrough', async () => {
    const { service, entitlement, findWalkthroughMd } = makeService({ lab: labRow({ isActive: false }) });

    await expect(service.getWalkthrough(7, 1)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.getWalkthrough(7, 1)).rejects.toMatchObject({
      statusCode: 404,
      errors: [{ code: 'LAB_NOT_FOUND' }],
    });
    expect(entitlement.assertLabAccess).not.toHaveBeenCalled();
    expect(findWalkthroughMd).not.toHaveBeenCalled();
  });

  it('throws 404 LAB_NOT_FOUND when the lab does not exist', async () => {
    const { service } = makeService({ lab: null });

    await expect(service.getWalkthrough(7, 404)).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'LAB_NOT_FOUND' }] });
  });

  it('propagates 403 when the entitlement check denies access, without reading the walkthrough', async () => {
    const { service, findWalkthroughMd } = makeService({
      access: async () => {
        throw new ForbiddenError('premium required');
      },
    });

    await expect(service.getWalkthrough(7, 1)).rejects.toBeInstanceOf(ForbiddenError);
    expect(findWalkthroughMd).not.toHaveBeenCalled();
  });

  it('propagates database failures instead of returning empty markdown', async () => {
    const { service } = makeService({
      markdown: async () => {
        throw new Error('db down');
      },
    });

    await expect(service.getWalkthrough(7, 1)).rejects.toThrow('db down');
  });
});
