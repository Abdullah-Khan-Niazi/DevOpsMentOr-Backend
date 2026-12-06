import { describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '../../../src/shared/errors';
import { SlidesService, type SlidesServiceDeps } from '../../../src/features/labs/services/SlidesService';

function makeService(options: {
  lab?: unknown;
  deck?: { fileId: number; title: string; source: 'lab' | 'module' | 'course' } | null;
  url?: string | null;
} = {}) {
  const repo = {
    findLabById: vi.fn(async () => (options.lab === undefined ? { labId: 5, isActive: true } : options.lab)),
  };
  const entitlement = { assertLabAccess: vi.fn(async () => undefined) };
  const resources = {
    resolveLabResources: vi.fn(async () => ({
      deck: options.deck === undefined ? { fileId: 77, title: 'Course deck', source: 'course' as const } : options.deck,
      hasWalkthrough: false,
    })),
    presignFile: vi.fn(async () => (options.url === undefined ? 'https://r2.example/deck.pdf' : options.url)),
  };
  const service = new SlidesService({ repo, entitlement, resources } as unknown as SlidesServiceDeps);
  return { service, entitlement, resources };
}

describe('SlidesService.getSlides (nearest deck via the content resolver)', () => {
  it('presigns the resolved deck and reports its title and source', async () => {
    const { service, entitlement, resources } = makeService();

    const result = await service.getSlides(7, 5);

    expect(entitlement.assertLabAccess).toHaveBeenCalledWith(7, 5);
    expect(resources.resolveLabResources).toHaveBeenCalledWith(5);
    expect(resources.presignFile).toHaveBeenCalledWith(77, 'application/pdf');
    expect(result).toMatchObject({ labId: 5, url: 'https://r2.example/deck.pdf', title: 'Course deck', source: 'course' });
    expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('404 SLIDES_NOT_FOUND when no deck resolves', async () => {
    const { service, resources } = makeService({ deck: null });

    await expect(service.getSlides(7, 5)).rejects.toBeInstanceOf(NotFoundError);
    expect(resources.presignFile).not.toHaveBeenCalled();
  });

  it('404 SLIDES_NOT_FOUND when the deck file has no R2 key', async () => {
    const { service } = makeService({ url: null });

    await expect(service.getSlides(7, 5)).rejects.toMatchObject({
      statusCode: 404,
      errors: [{ code: 'SLIDES_NOT_FOUND' }],
    });
  });

  it('404 LAB_NOT_FOUND for an inactive lab, before entitlement', async () => {
    const { service, entitlement } = makeService({ lab: { labId: 5, isActive: false } });

    await expect(service.getSlides(7, 5)).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'LAB_NOT_FOUND' }] });
    expect(entitlement.assertLabAccess).not.toHaveBeenCalled();
  });
});
