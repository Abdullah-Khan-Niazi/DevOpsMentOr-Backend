import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, ConflictError, NotFoundError, ERROR_CODES } from '../../../src/shared/errors';
import { MediaService } from '../../../src/features/media/services/media.service';
import type { MediaRepositoryPort, MediaStorage } from '../../../src/features/media/services/media.service';

vi.mock('../../../src/app/database', () => ({
  db: { transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ tag: 'tx' })) },
}));

type Fn = ReturnType<typeof vi.fn>;
type MockedRepo = { [K in keyof MediaRepositoryPort]: Fn };
type MockedStorage = { [K in keyof MediaStorage]: Fn };

const MB = 1024 * 1024;
const actor = { userId: 7 };

function fileRow(overrides: Record<string, unknown> = {}) {
  return {
    fileId: 11,
    userId: 7,
    fileName: 'Linux.pdf',
    filePath: 'Slides/Module-1/Linux.pdf',
    fileSizeBytes: 1000,
    mimeType: 'application/pdf',
    fileHash: 'etag-1',
    storageType: 's3' as const,
    bucketName: 'bucket',
    objectKey: 'Slides/Module-1/Linux.pdf',
    isPublic: false,
    uploadIp: null,
    downloadsCount: 0,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
    ...overrides,
  };
}

function makeRepo(): MockedRepo {
  return {
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ tag: 'tx' })),
    findById: vi.fn(async () => fileRow()),
    findByKey: vi.fn(async () => null),
    listPage: vi.fn(async () => ({ rows: [], total: 0 })),
    listUnderPrefix: vi.fn(async () => []),
    countUsages: vi.fn(async () => 0),
    listUsages: vi.fn(async () => []),
    insertFile: vi.fn(async () => 99),
    updateFile: vi.fn(async () => undefined),
    deleteFile: vi.fn(async () => undefined),
    deleteContentResourcesForFile: vi.fn(async () => undefined),
    clearLessonVideoUrl: vi.fn(async () => undefined),
    retargetLessonVideoUrl: vi.fn(async () => undefined),
  } as unknown as MockedRepo;
}

function makeStorage(): MockedStorage {
  return {
    presignPut: vi.fn(async () => 'https://r2.test/put'),
    createMultipartUpload: vi.fn(async () => 'upload-1'),
    presignUploadPart: vi.fn(
      async (_k: string, _u: string, n: number) => `https://r2.test/part/${n}`,
    ),
    completeMultipartUpload: vi.fn(async () => undefined),
    headObject: vi.fn(async () => ({
      sizeBytes: 1000,
      contentType: 'application/pdf',
      etag: 'etag-2',
    })),
    copyObject: vi.fn(async () => undefined),
    deleteObject: vi.fn(async () => undefined),
    listLevel: vi.fn(async () => ({ objects: [], folders: [] })),
    listAll: vi.fn(async () => []),
    presignGet: vi.fn(async () => 'https://r2.test/get'),
  } as unknown as MockedStorage;
}

function codeOf(error: unknown): unknown {
  return ((error as AppError).errors[0] as { code?: unknown } | undefined)?.code;
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected rejection');
}

describe('MediaService.delete (usage guard)', () => {
  let repo: MockedRepo;
  let storage: MockedStorage;
  let service: MediaService;

  beforeEach(() => {
    repo = makeRepo();
    storage = makeStorage();
    service = new MediaService({
      repo: repo as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });
  });

  it('deletes an unused file without force', async () => {
    const result = await service.delete(11, false);
    expect(result).toEqual({ fileId: 11, key: 'Slides/Module-1/Linux.pdf', detachedUsages: 0 });
    expect(repo.deleteFile).toHaveBeenCalledWith(11, { tag: 'tx' });
    expect(storage.deleteObject).toHaveBeenCalledWith('Slides/Module-1/Linux.pdf');
  });

  it('refuses a used file with 409 MEDIA_IN_USE and the usages, touching nothing', async () => {
    const usages = [
      { ownerType: 'module', ownerId: 3, ownerTitle: 'Module 1', role: 'deck' },
      { ownerType: 'lesson', ownerId: 40, ownerTitle: 'Intro', role: 'video' },
    ];
    repo.listUsages.mockResolvedValueOnce(usages);

    const error = await captureError(service.delete(11, false));
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as AppError).statusCode).toBe(409);
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_IN_USE);
    expect((error as AppError).errors[0]).toMatchObject({ usages });

    expect(repo.transaction).not.toHaveBeenCalled();
    expect(repo.deleteFile).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('with force detaches content resources and lesson video URLs, then removes row and object', async () => {
    repo.listUsages.mockResolvedValueOnce([
      { ownerType: 'course', ownerId: 1, ownerTitle: 'C01', role: 'deck' },
    ]);

    const result = await service.delete(11, true);

    expect(result.detachedUsages).toBe(1);
    expect(repo.deleteContentResourcesForFile).toHaveBeenCalledWith(11, { tag: 'tx' });
    expect(repo.clearLessonVideoUrl).toHaveBeenCalledWith('Slides/Module-1/Linux.pdf', {
      tag: 'tx',
    });
    expect(repo.deleteFile).toHaveBeenCalledWith(11, { tag: 'tx' });
    expect(storage.deleteObject).toHaveBeenCalledWith('Slides/Module-1/Linux.pdf');
  });

  it('keeps the row removal when the object delete fails after the rows are gone', async () => {
    storage.deleteObject.mockRejectedValueOnce(new Error('r2 down'));
    await expect(service.delete(11, false)).resolves.toMatchObject({ fileId: 11 });
    expect(repo.deleteFile).toHaveBeenCalled();
  });

  it('returns 404 MEDIA_NOT_FOUND for an unknown file', async () => {
    repo.findById.mockResolvedValueOnce(null);
    const error = await captureError(service.delete(999, false));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_NOT_FOUND);
  });
});

describe('MediaService.rename', () => {
  let repo: MockedRepo;
  let storage: MockedStorage;
  let service: MediaService;

  beforeEach(() => {
    repo = makeRepo();
    storage = makeStorage();
    service = new MediaService({
      repo: repo as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });
    repo.findById.mockResolvedValue(fileRow());
    storage.headObject.mockImplementation(async (key: string) =>
      key === 'Slides/Module-1/Linux.pdf'
        ? { sizeBytes: 1000, contentType: 'application/pdf', etag: 'etag-1' }
        : null,
    );
  });

  it('copies, retargets the row and lesson keys in one transaction, then deletes the old object', async () => {
    const result = await service.rename(11, 'Slides/Module-1/Linux-v2.pdf');

    expect(storage.copyObject).toHaveBeenCalledWith(
      'Slides/Module-1/Linux.pdf',
      'Slides/Module-1/Linux-v2.pdf',
    );
    expect(repo.updateFile).toHaveBeenCalledWith(
      11,
      {
        objectKey: 'Slides/Module-1/Linux-v2.pdf',
        filePath: 'Slides/Module-1/Linux-v2.pdf',
        fileName: 'Linux-v2.pdf',
      },
      { tag: 'tx' },
    );
    expect(repo.retargetLessonVideoUrl).toHaveBeenCalledWith(
      'Slides/Module-1/Linux.pdf',
      'Slides/Module-1/Linux-v2.pdf',
      { tag: 'tx' },
    );
    expect(storage.deleteObject).toHaveBeenCalledWith('Slides/Module-1/Linux.pdf');
    expect(result.key).toBeDefined();
  });

  it('is a no-op for the same key', async () => {
    await service.rename(11, 'Slides/Module-1/Linux.pdf');
    expect(storage.copyObject).not.toHaveBeenCalled();
    expect(repo.updateFile).not.toHaveBeenCalled();
  });

  it('refuses a target key already used by another row (409)', async () => {
    repo.findByKey.mockResolvedValueOnce(
      fileRow({ fileId: 50, objectKey: 'Slides/Module-1/Other.pdf' }),
    );
    const error = await captureError(service.rename(11, 'Slides/Module-1/Other.pdf'));
    expect(error).toBeInstanceOf(ConflictError);
    expect(storage.copyObject).not.toHaveBeenCalled();
  });

  it('refuses a target key that already exists in R2 (409)', async () => {
    storage.headObject.mockResolvedValueOnce({
      sizeBytes: 1,
      contentType: 'application/pdf',
      etag: 'x',
    });
    const error = await captureError(service.rename(11, 'Slides/Module-1/Taken.pdf'));
    expect(error).toBeInstanceOf(ConflictError);
    expect(storage.copyObject).not.toHaveBeenCalled();
  });

  it('rejects an invalid target key before touching storage', async () => {
    const error = await captureError(service.rename(11, 'Slides/../escape.pdf'));
    expect((error as AppError).statusCode).toBe(400);
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_INVALID_KEY);
    expect(storage.headObject).not.toHaveBeenCalled();
  });
});

describe('MediaService.initUpload', () => {
  let storage: MockedStorage;
  let service: MediaService;

  beforeEach(() => {
    storage = makeStorage();
    service = new MediaService({
      repo: makeRepo() as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });
  });

  it('returns a single presigned PUT up to 100 MB', async () => {
    const result = await service.initUpload({
      key: 'Videos/a.mp4',
      contentType: 'video/mp4',
      sizeBytes: 100 * MB,
    });
    expect(result).toEqual({
      mode: 'single',
      url: 'https://r2.test/put',
      headers: { 'Content-Type': 'video/mp4' },
    });
    expect(storage.presignPut).toHaveBeenCalledWith('Videos/a.mp4', 'video/mp4', 15 * 60);
    expect(storage.createMultipartUpload).not.toHaveBeenCalled();
  });

  it('plans 64 MB multipart parts above 100 MB, rounding the part count up', async () => {
    const sizeBytes = 200 * MB + 1;
    const result = await service.initUpload({
      key: 'Videos/big.mp4',
      contentType: 'video/mp4',
      sizeBytes,
    });
    expect(result.mode).toBe('multipart');
    if (result.mode !== 'multipart') throw new Error('unreachable');
    expect(result.uploadId).toBe('upload-1');
    expect(result.partSize).toBe(64 * MB);
    expect(result.parts.map((part) => part.partNumber)).toEqual([1, 2, 3, 4]);
    expect(storage.presignUploadPart).toHaveBeenCalledTimes(4);
  });

  it('rejects a disallowed type before presigning', async () => {
    const error = await captureError(
      service.initUpload({
        key: 'Misc/run.exe',
        contentType: 'application/x-msdownload',
        sizeBytes: 10,
      }),
    );
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_TYPE_NOT_ALLOWED);
    expect(storage.presignPut).not.toHaveBeenCalled();
  });

  it('rejects an oversized PDF with MEDIA_TOO_LARGE', async () => {
    const error = await captureError(
      service.initUpload({
        key: 'Slides/huge.pdf',
        contentType: 'application/pdf',
        sizeBytes: 201 * MB,
      }),
    );
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_TOO_LARGE);
  });
});

describe('MediaService.completeUpload', () => {
  let repo: MockedRepo;
  let storage: MockedStorage;
  let service: MediaService;

  beforeEach(() => {
    repo = makeRepo();
    storage = makeStorage();
    service = new MediaService({
      repo: repo as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });
  });

  it('completes multipart, HEADs the object and inserts a new row', async () => {
    repo.findById.mockResolvedValueOnce(fileRow({ fileId: 99, objectKey: 'Videos/big.mp4' }));
    await service.completeUpload(actor, {
      key: 'Videos/big.mp4',
      uploadId: 'upload-1',
      parts: [{ partNumber: 1, etag: 'a' }],
    });
    expect(storage.completeMultipartUpload).toHaveBeenCalledWith('Videos/big.mp4', 'upload-1', [
      { partNumber: 1, etag: 'a' },
    ]);
    expect(repo.insertFile).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        objectKey: 'Videos/big.mp4',
        bucketName: 'bucket',
        fileHash: 'etag-2',
      }),
      { tag: 'tx' },
    );
  });

  it('replaces the content of an existing row and keeps its fileId', async () => {
    repo.findById
      .mockResolvedValueOnce(fileRow())
      .mockResolvedValueOnce(fileRow({ fileSizeBytes: 1000 }));
    const result = await service.completeUpload(actor, {
      key: 'Slides/Module-1/Linux.pdf',
      replaceFileId: 11,
    });
    expect(repo.updateFile).toHaveBeenCalledWith(
      11,
      { fileSizeBytes: 1000, mimeType: 'application/pdf', fileHash: 'etag-2' },
      { tag: 'tx' },
    );
    expect(repo.insertFile).not.toHaveBeenCalled();
    expect(result.fileId).toBe(11);
  });

  it('rejects a replacement whose key differs from the replaced row', async () => {
    repo.findById.mockResolvedValueOnce(fileRow());
    const error = await captureError(
      service.completeUpload(actor, { key: 'Slides/Module-1/Other.pdf', replaceFileId: 11 }),
    );
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_INVALID_KEY);
    expect(repo.updateFile).not.toHaveBeenCalled();
  });

  it('deletes an uploaded object that fails validation when no row uses it', async () => {
    storage.headObject.mockResolvedValueOnce({
      sizeBytes: 300 * MB,
      contentType: 'application/pdf',
      etag: 'x',
    });
    const error = await captureError(service.completeUpload(actor, { key: 'Slides/bad.pdf' }));
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_TOO_LARGE);
    expect(storage.deleteObject).toHaveBeenCalledWith('Slides/bad.pdf');
    expect(repo.insertFile).not.toHaveBeenCalled();
  });

  it('keeps an invalid object in place when a row already uses the key', async () => {
    storage.headObject.mockResolvedValueOnce({
      sizeBytes: 300 * MB,
      contentType: 'application/pdf',
      etag: 'x',
    });
    repo.findByKey.mockResolvedValueOnce(fileRow());
    await expect(
      service.completeUpload(actor, { key: 'Slides/Module-1/Linux.pdf' }),
    ).rejects.toBeInstanceOf(AppError);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('returns 404 when the object is not in storage', async () => {
    storage.headObject.mockResolvedValueOnce(null);
    const error = await captureError(service.completeUpload(actor, { key: 'Slides/none.pdf' }));
    expect(error).toBeInstanceOf(NotFoundError);
  });
});

describe('MediaService.sync', () => {
  let repo: MockedRepo;
  let storage: MockedStorage;
  let service: MediaService;

  beforeEach(() => {
    repo = makeRepo();
    storage = makeStorage();
    service = new MediaService({
      repo: repo as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });
  });

  it('creates rows for new objects, updates changed ones and skips invalid keys', async () => {
    storage.listAll.mockResolvedValueOnce([
      { key: 'Slides/Module-1/New.pdf', sizeBytes: 5, etag: 'e1', lastModified: null },
      { key: 'Slides/Module-1/Linux.pdf', sizeBytes: 2000, etag: 'etag-1', lastModified: null },
      { key: 'Slides/Module-1/bad..pdf', sizeBytes: 5, etag: 'e2', lastModified: null },
    ]);
    repo.listUnderPrefix.mockResolvedValueOnce([fileRow()]);

    const result = await service.sync(actor, { prefix: '' });

    expect(result).toEqual({
      prefix: '',
      scanned: 3,
      created: 1,
      updated: 1,
      removed: 0,
      missingInUse: 0,
      skipped: 1,
    });
    expect(repo.insertFile).toHaveBeenCalledWith(
      expect.objectContaining({
        objectKey: 'Slides/Module-1/New.pdf',
        mimeType: 'application/pdf',
        userId: 7,
      }),
    );
    expect(repo.updateFile).toHaveBeenCalledWith(11, { fileSizeBytes: 2000, fileHash: 'etag-1' });
  });

  it('deletes unused rows whose object vanished and keeps used ones', async () => {
    storage.listAll.mockResolvedValueOnce([]);
    repo.listUnderPrefix.mockResolvedValueOnce([
      fileRow({ fileId: 1, objectKey: 'Slides/Module-1/Gone.pdf' }),
      fileRow({ fileId: 2, objectKey: 'Slides/Module-1/InUse.pdf' }),
    ]);
    repo.countUsages.mockImplementation(async (fileId: number) => (fileId === 2 ? 3 : 0));

    const result = await service.sync(actor, { prefix: 'Slides/' });

    expect(result.removed).toBe(1);
    expect(result.missingInUse).toBe(1);
    expect(repo.deleteFile).toHaveBeenCalledTimes(1);
    expect(repo.deleteFile).toHaveBeenCalledWith(1);
  });
});

describe('MediaService.list and folders', () => {
  let repo: MockedRepo;
  let storage: MockedStorage;
  let service: MediaService;

  beforeEach(() => {
    repo = makeRepo();
    storage = makeStorage();
    service = new MediaService({
      repo: repo as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });
  });

  it('maps rows to DTOs with usageCount', async () => {
    repo.listPage.mockResolvedValueOnce({ rows: [{ file: fileRow(), usageCount: 4 }], total: 1 });
    const result = await service.list({ prefix: 'Slides/', q: 'lin', page: 1, pageSize: 50 });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      fileId: 11,
      key: 'Slides/Module-1/Linux.pdf',
      usageCount: 4,
      sizeBytes: 1000,
    });
  });

  it('merges one folder level: DB rows directly under the prefix plus unsynced R2 objects', async () => {
    storage.listLevel.mockResolvedValueOnce({
      objects: [
        { key: 'Slides/Module-1/Linux.pdf', sizeBytes: 1000, etag: 'etag-1', lastModified: null },
        { key: 'Slides/Module-1/Fresh.pdf', sizeBytes: 9, etag: 'z', lastModified: null },
      ],
      folders: ['Slides/Module-1/Sub/'],
    });
    repo.listUnderPrefix.mockResolvedValueOnce([
      fileRow(),
      fileRow({ fileId: 12, objectKey: 'Slides/Module-1/Sub/deep.pdf' }),
    ]);

    const result = await service.folders({ prefix: 'Slides/Module-1' });

    expect(result.prefix).toBe('Slides/Module-1/');
    expect(result.folders).toEqual(['Slides/Module-1/Sub/']);
    expect(result.files.map((file) => file.key)).toEqual([
      'Slides/Module-1/Linux.pdf',
      'Slides/Module-1/Fresh.pdf',
    ]);
    expect(result.files[1]).toMatchObject({ fileId: null, usageCount: 0 });
  });
});

describe('MediaService.usage and previewUrl', () => {
  it('returns usages for the file key and a presigned GET', async () => {
    const repo = makeRepo();
    const storage = makeStorage();
    repo.listUsages.mockResolvedValueOnce([
      { ownerType: 'lab', ownerId: 2, ownerTitle: 'Lab', role: 'deck' },
    ]);
    const service = new MediaService({
      repo: repo as unknown as MediaRepositoryPort,
      storage: storage as unknown as MediaStorage,
      bucketName: 'bucket',
    });

    await expect(service.usage(11)).resolves.toEqual([
      { ownerType: 'lab', ownerId: 2, ownerTitle: 'Lab', role: 'deck' },
    ]);
    expect(repo.listUsages).toHaveBeenCalledWith(11, 'Slides/Module-1/Linux.pdf');

    const preview = await service.previewUrl(11);
    expect(preview.url).toBe('https://r2.test/get');
    expect(storage.presignGet).toHaveBeenCalledWith(
      'Slides/Module-1/Linux.pdf',
      900,
      'application/pdf',
    );
  });
});
