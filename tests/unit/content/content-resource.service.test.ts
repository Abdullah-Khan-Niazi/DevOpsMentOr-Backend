import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictError, NotFoundError } from '../../../src/shared/errors';
import {
  ContentResourceService,
  type ContentResourceServiceDeps,
} from '../../../src/features/content/services/content-resource.service';
import type { ContentResourceRepository } from '../../../src/features/content/repositories/content-resource.repository';

type Fn = ReturnType<typeof vi.fn>;

function resourceRow(overrides: Record<string, unknown> = {}) {
  return {
    resourceId: 1,
    ownerType: 'course',
    ownerId: 1,
    role: 'deck',
    title: 'Deck',
    sortOrder: 0,
    fileId: 100,
    fileName: 'deck.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    objectKey: 'Slides/Module-1/deck.pdf',
    storageType: 's3',
    ...overrides,
  };
}

function courseRow(overrides: Record<string, unknown> = {}) {
  return {
    ...resourceRow({ resourceId: 1, ownerType: 'course', ownerId: 1, role: 'deck', fileId: 100 }),
    moduleTitle: null,
    moduleOrder: null,
    ...overrides,
  };
}

/** Repository double. Each method is a vi.fn so tests can override one at a time. */
function makeRepo(overrides: Record<string, Fn> = {}) {
  const repo: Record<string, Fn> = {
    ownerExists: vi.fn(async () => true),
    findFileById: vi.fn(async () => ({ fileId: 100, fileName: 'deck.pdf', mimeType: 'application/pdf', storageType: 's3', objectKey: 'Slides/Module-1/deck.pdf' })),
    findResourceByOwnerFile: vi.fn(async () => null),
    countDecks: vi.fn(async () => 0),
    insertResource: vi.fn(async () => 5),
    findResourceById: vi.fn(async () => resourceRow()),
    listByOwner: vi.fn(async () => []),
    updateResource: vi.fn(async () => undefined),
    deleteResource: vi.fn(async () => undefined),
    findLabWalkthrough: vi.fn(async () => ({ walkthroughMd: '# Walkthrough' })),
    findDeckRow: vi.fn(async () => null),
    listLabModules: vi.fn(async () => []),
    listModuleDeckRows: vi.fn(async () => []),
    listCourseResourceRows: vi.fn(async () => []),
    ...overrides,
  };
  return repo;
}

function makeService(repoOverrides: Record<string, Fn> = {}, r2Overrides: Partial<ContentResourceServiceDeps['r2']> = {}) {
  const repo = makeRepo(repoOverrides);
  const r2 = {
    isConfigured: vi.fn(() => true),
    presign: vi.fn(async (key: string, _ttl: number, disposition: string) => `https://r2.example/${key}?d=${disposition}`),
    ...r2Overrides,
  };
  const service = new ContentResourceService({
    repo: repo as unknown as ContentResourceRepository,
    r2,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  return { service, repo, r2 };
}

describe('ContentResourceService.resolveLabResources (lab > module > course)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prefers the lab deck over the module and course decks', async () => {
    const { service, repo } = makeService({
      findDeckRow: vi.fn(async (ownerType: string) => (ownerType === 'lab' ? resourceRow({ ownerType: 'lab', ownerId: 9, fileId: 201, title: 'Lab deck' }) : resourceRow({ fileId: 999 }))),
      listLabModules: vi.fn(async () => [{ moduleId: 10, courseId: 1 }]),
    });

    const result = await service.resolveLabResources(9);

    expect(result).toEqual({ deck: { fileId: 201, title: 'Lab deck', source: 'lab' }, hasWalkthrough: true });
    expect(repo.findDeckRow).toHaveBeenCalledTimes(1);
  });

  it('falls back to the module deck when the lab has none', async () => {
    const { service } = makeService({
      findDeckRow: vi.fn(async (ownerType: string, ownerId: number) => {
        if (ownerType === 'module' && ownerId === 11) return resourceRow({ ownerType: 'module', ownerId: 11, fileId: 311, title: 'Module 2 deck' });
        if (ownerType === 'course') return resourceRow({ fileId: 999 });
        return null;
      }),
      listLabModules: vi.fn(async () => [{ moduleId: 10, courseId: 1 }, { moduleId: 11, courseId: 1 }]),
    });

    const result = await service.resolveLabResources(9);

    expect(result.deck).toEqual({ fileId: 311, title: 'Module 2 deck', source: 'module' });
  });

  it('falls back to the course deck when neither the lab nor its modules have one', async () => {
    const { service } = makeService({
      findDeckRow: vi.fn(async (ownerType: string, ownerId: number) =>
        ownerType === 'course' && ownerId === 2 ? resourceRow({ ownerType: 'course', ownerId: 2, fileId: 402, title: 'Course deck' }) : null),
      listLabModules: vi.fn(async () => [{ moduleId: 10, courseId: 2 }]),
    });

    const result = await service.resolveLabResources(9);

    expect(result.deck).toEqual({ fileId: 402, title: 'Course deck', source: 'course' });
  });

  it('reports no deck and no walkthrough when nothing is attached', async () => {
    const { service } = makeService({
      findLabWalkthrough: vi.fn(async () => ({ walkthroughMd: '   ' })),
      listLabModules: vi.fn(async () => [{ moduleId: 10, courseId: 1 }]),
    });

    await expect(service.resolveLabResources(9)).resolves.toEqual({ deck: null, hasWalkthrough: false });
  });

  it('reports no deck for a missing lab without throwing', async () => {
    const { service } = makeService({ findLabWalkthrough: vi.fn(async () => null) });

    await expect(service.resolveLabResources(404)).resolves.toEqual({ deck: null, hasWalkthrough: false });
  });
});

describe('ContentResourceService.listCourseLearnerResources (de-duplicated by file)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists course rows first, then module rows in module order, once per file', async () => {
    const rows = [
      courseRow({ resourceId: 1, fileId: 100, role: 'deck', objectKey: 'Slides/Module-1/Course.pdf', fileName: 'Course.pdf' }),
      courseRow({ resourceId: 2, fileId: 103, role: 'attachment', sortOrder: 2, objectKey: 'Resources/C01/notes.pdf', fileName: 'notes.pdf', mimeType: 'application/pdf' }),
      // Same file attached to module 10 as its deck: must not appear twice.
      courseRow({ resourceId: 3, ownerType: 'module', ownerId: 10, moduleTitle: 'Basics', moduleOrder: 1, fileId: 100, role: 'deck' }),
      courseRow({ resourceId: 4, ownerType: 'module', ownerId: 10, moduleTitle: 'Basics', moduleOrder: 1, fileId: 102, role: 'video', objectKey: 'Videos/intro.mp4', fileName: 'intro.mp4', mimeType: 'video/mp4' }),
      courseRow({ resourceId: 5, ownerType: 'module', ownerId: 11, moduleTitle: 'Advanced', moduleOrder: 2, fileId: 104, role: 'deck', objectKey: 'Slides/Module-2/Adv.pdf', fileName: 'Adv.pdf' }),
    ];
    const { service, repo } = makeService({ listCourseResourceRows: vi.fn(async () => rows) });

    const result = await service.listCourseLearnerResources(1);

    expect(repo.listCourseResourceRows).toHaveBeenCalledWith(1);
    expect(result.courseId).toBe(1);
    expect(result.resources.map((resource) => resource.fileId)).toEqual([100, 103, 102, 104]);
    expect(result.resources[0]).toMatchObject({ scope: 'course', moduleId: null, moduleTitle: null, role: 'deck' });
    expect(result.resources[2]).toMatchObject({ scope: 'module', moduleId: 10, moduleTitle: 'Basics', role: 'video' });
    expect(result.resources[3]).toMatchObject({ scope: 'module', moduleId: 11, moduleTitle: 'Advanced' });
    expect(result.resources[0]).toMatchObject({
      url: 'https://r2.example/Slides/Module-1/Course.pdf?d=inline',
      downloadUrl: 'https://r2.example/Slides/Module-1/Course.pdf?d=attachment',
      expiresAt: '2026-01-01T01:00:00.000Z',
    });
  });

  it('skips a file whose presign fails and keeps the rest', async () => {
    const rows = [
      courseRow({ resourceId: 1, fileId: 100, objectKey: 'bad.pdf' }),
      courseRow({ resourceId: 2, fileId: 101, role: 'attachment', objectKey: 'good.pdf' }),
    ];
    const { service } = makeService(
      { listCourseResourceRows: vi.fn(async () => rows) },
      {
        presign: vi.fn(async (key: string) => {
          if (key === 'bad.pdf') throw new Error('presign failed');
          return `https://r2.example/${key}`;
        }),
      },
    );

    const result = await service.listCourseLearnerResources(1);

    expect(result.resources.map((resource) => resource.fileId)).toEqual([101]);
  });

  it('returns an empty list when R2 is not configured', async () => {
    const { service, repo } = makeService({}, { isConfigured: vi.fn(() => false) });

    await expect(service.listCourseLearnerResources(1)).resolves.toEqual({ courseId: 1, resources: [] });
    expect(repo.listCourseResourceRows).not.toHaveBeenCalled();
  });
});

describe('ContentResourceService owner-scoped writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('attaches a stored S3 file and returns the resource with its file', async () => {
    const { service, repo } = makeService();

    const dto = await service.attach('course', 1, { fileId: 100, role: 'deck' });

    expect(repo.insertResource).toHaveBeenCalledWith({
      ownerType: 'course', ownerId: 1, fileId: 100, role: 'deck', title: 'deck.pdf', sortOrder: 0,
    });
    expect(dto).toMatchObject({ resourceId: 1, role: 'deck', file: { fileId: 100, key: 'Slides/Module-1/deck.pdf' } });
  });

  it('409 RESOURCE_EXISTS when the same file is already attached to the owner', async () => {
    const { service, repo } = makeService({ findResourceByOwnerFile: vi.fn(async () => resourceRow()) });

    const error = await service.attach('course', 1, { fileId: 100, role: 'attachment' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictError);
    expect((error as ConflictError).errors?.[0]).toMatchObject({ code: 'RESOURCE_EXISTS' });
    expect(repo.insertResource).not.toHaveBeenCalled();
  });

  it('409 DECK_EXISTS when the owner already has a deck', async () => {
    const { service, repo } = makeService({ countDecks: vi.fn(async () => 1) });

    const error = await service.attach('module', 10, { fileId: 100, role: 'deck' }).catch((e: unknown) => e);

    expect((error as ConflictError).errors?.[0]).toMatchObject({ code: 'DECK_EXISTS' });
    expect(repo.insertResource).not.toHaveBeenCalled();
  });

  it('maps a duplicate-key insert race to 409 RESOURCE_EXISTS', async () => {
    const { service } = makeService({
      insertResource: vi.fn(async () => {
        throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
      }),
    });

    await expect(service.attach('lab', 9, { fileId: 100, role: 'attachment' })).rejects.toMatchObject({
      statusCode: 409,
      errors: [{ code: 'RESOURCE_EXISTS' }],
    });
  });

  it('404 for an unknown owner and for a file that is not an S3 object', async () => {
    const missingOwner = makeService({ ownerExists: vi.fn(async () => false) });
    await expect(missingOwner.service.attach('course', 404, { fileId: 100, role: 'deck' })).rejects.toBeInstanceOf(NotFoundError);

    const localFile = makeService({
      findFileById: vi.fn(async () => ({ fileId: 100, fileName: 'x.pdf', mimeType: null, storageType: 'local', objectKey: null })),
    });
    await expect(localFile.service.attach('course', 1, { fileId: 100, role: 'deck' })).rejects.toMatchObject({
      statusCode: 404,
      errors: [{ code: 'MEDIA_NOT_FOUND' }],
    });
  });

  it('PATCH updates title and sort order, 404 RESOURCE_NOT_FOUND for an unknown resource', async () => {
    const { service, repo } = makeService({
      findResourceById: vi.fn(async () => resourceRow()),
    });
    await service.update(1, { title: 'New title', sortOrder: 3 });
    expect(repo.updateResource).toHaveBeenCalledWith(1, { title: 'New title', sortOrder: 3 });

    const missing = makeService({ findResourceById: vi.fn(async () => null) });
    await expect(missing.service.update(77, { title: 'x' })).rejects.toMatchObject({
      statusCode: 404,
      errors: [{ code: 'RESOURCE_NOT_FOUND' }],
    });
  });
});

describe('ContentResourceService module deck URLs', () => {
  it('returns presigned inline URLs keyed by module id and omits modules without a deck', async () => {
    const { service, r2 } = makeService({
      listModuleDeckRows: vi.fn(async () => [
        resourceRow({ ownerType: 'module', ownerId: 10, fileId: 1, objectKey: 'Slides/Module-1/Linux.pdf' }),
      ]),
    });

    const urls = await service.moduleDeckUrls([10, 11]);

    expect([...urls.entries()]).toEqual([[10, 'https://r2.example/Slides/Module-1/Linux.pdf?d=inline']]);
    expect(r2.presign).toHaveBeenCalledWith('Slides/Module-1/Linux.pdf', 3600, 'inline', 'application/pdf');
  });

  it('returns an empty map without querying when there are no modules or R2 is off', async () => {
    const { service, repo } = makeService({}, { isConfigured: vi.fn(() => false) });

    expect((await service.moduleDeckUrls([10])).size).toBe(0);
    expect(repo.listModuleDeckRows).not.toHaveBeenCalled();
  });
});
