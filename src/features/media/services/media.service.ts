import { env } from '../../../app/config';
import { ConflictError, NotFoundError, BadRequestError, ERROR_CODES } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import type {
  MediaActor,
  MediaFileDto,
  MediaFolderListingDto,
  MediaListResultDto,
  MediaSyncResultDto,
  MediaUnsyncedObjectDto,
  MediaUploadCompleteInput,
  MediaUploadInitDto,
  MediaUsageDto,
} from '../dto/media.dto';
import {
  copyR2Object,
  createR2MultipartUpload,
  completeR2MultipartUpload,
  deleteR2Object,
  headR2Object,
  listAllR2Objects,
  listR2Level,
  presignR2Object,
  presignR2Put,
  presignR2UploadPart,
  requireR2,
  type R2HeadInfo,
  type R2Listing,
  type R2ObjectInfo,
} from '../adapters/r2.client';
import type { FileRow, MediaRepository } from '../repositories/media.repository';
import { mediaRepository } from '../repositories/media.repository';
import {
  MEDIA_MULTIPART_PART_SIZE,
  MEDIA_SINGLE_UPLOAD_MAX_BYTES,
  assertAllowedMediaUpload,
  assertValidMediaKey,
  fileNameFromKey,
  getMediaKeyError,
  mediaMimeFromKey,
  type MediaFolderQueryDto,
  type MediaListQueryDto,
  type MediaUploadInitBodyDto,
} from '../validators/media.validator';

/** Single presigned PUT lifetime (contract: 15 minutes). */
export const MEDIA_PUT_TTL_SECONDS = 15 * 60;
/** Multipart parts are all presigned up front, so they live for a long upload session. */
export const MEDIA_PART_TTL_SECONDS = 12 * 60 * 60;
/** Preview GET lifetime. */
export const MEDIA_GET_TTL_SECONDS = 15 * 60;

/** Object-storage operations the service needs; injectable for tests. */
export interface MediaStorage {
  presignPut(key: string, contentType: string, ttlSeconds: number): Promise<string>;
  createMultipartUpload(key: string, contentType: string): Promise<string>;
  presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    ttlSeconds: number,
  ): Promise<string>;
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void>;
  headObject(key: string): Promise<R2HeadInfo | null>;
  copyObject(fromKey: string, toKey: string): Promise<void>;
  deleteObject(key: string): Promise<void>;
  listLevel(prefix: string): Promise<R2Listing>;
  listAll(prefix: string): Promise<R2ObjectInfo[]>;
  presignGet(key: string, ttlSeconds: number, contentType: string | null): Promise<string>;
}

export type MediaRepositoryPort = Pick<
  MediaRepository,
  | 'transaction'
  | 'findById'
  | 'findByKey'
  | 'listPage'
  | 'listUnderPrefix'
  | 'countUsages'
  | 'listUsages'
  | 'insertFile'
  | 'updateFile'
  | 'deleteFile'
  | 'deleteContentResourcesForFile'
  | 'clearLessonVideoUrl'
  | 'retargetLessonVideoUrl'
>;

export interface MediaServiceDeps {
  repo: MediaRepositoryPort;
  storage: MediaStorage;
  bucketName: string;
}

const r2Storage: MediaStorage = {
  presignPut: presignR2Put,
  createMultipartUpload: createR2MultipartUpload,
  presignUploadPart: presignR2UploadPart,
  completeMultipartUpload: completeR2MultipartUpload,
  headObject: headR2Object,
  copyObject: copyR2Object,
  deleteObject: deleteR2Object,
  listLevel: listR2Level,
  listAll: listAllR2Objects,
  presignGet: async (key, ttlSeconds, contentType) => {
    requireR2();
    return presignR2Object(key, ttlSeconds, 'inline', contentType ?? undefined);
  },
};

function defaultDeps(): MediaServiceDeps {
  return { repo: mediaRepository, storage: r2Storage, bucketName: env.R2_BUCKET };
}

function notFound(): NotFoundError {
  return new NotFoundError('File not found.', [{ code: ERROR_CODES.MEDIA_NOT_FOUND }]);
}

function toIso(value: Date | null | undefined): string {
  return (value ?? new Date(0)).toISOString();
}

function toFileDto(row: FileRow, usageCount: number): MediaFileDto {
  return {
    fileId: row.fileId,
    key: row.objectKey ?? row.filePath,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.fileSizeBytes,
    updatedAt: toIso(row.updatedAt),
    usageCount,
  };
}

/** Normalises a folder prefix to end with `/` (or be empty for the bucket root). */
function folderPrefix(prefix: string): string {
  if (prefix === '') return '';
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  assertValidMediaKey(normalized.slice(0, -1));
  return normalized;
}

/** Admin media manager over R2 objects tracked in the `files` table. */
export class MediaService {
  constructor(private readonly deps: MediaServiceDeps = defaultDeps()) {}

  async list(query: MediaListQueryDto): Promise<MediaListResultDto> {
    const { rows, total } = await this.deps.repo.listPage({
      prefix: query.prefix,
      q: query.q,
      page: query.page,
      pageSize: query.pageSize,
    });
    return {
      items: rows.map((row) => toFileDto(row.file, row.usageCount)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /** One folder level: R2 delimiter listing merged with `files` rows under the prefix. */
  async folders(query: MediaFolderQueryDto): Promise<MediaFolderListingDto> {
    const prefix = folderPrefix(query.prefix);
    const [listing, dbRows] = await Promise.all([
      this.deps.storage.listLevel(prefix),
      this.deps.repo.listUnderPrefix(prefix),
    ]);

    const directRows = dbRows.filter((row) => {
      const key = row.objectKey ?? '';
      return key.startsWith(prefix) && !key.slice(prefix.length).includes('/');
    });
    const dbKeys = new Set(directRows.map((row) => row.objectKey));

    const dbFiles = await Promise.all(
      directRows.map(async (row) =>
        toFileDto(row, await this.deps.repo.countUsages(row.fileId, row.objectKey ?? row.filePath)),
      ),
    );
    const unsynced: MediaUnsyncedObjectDto[] = listing.objects
      .filter((object) => !dbKeys.has(object.key))
      .map((object) => ({
        fileId: null,
        key: object.key,
        fileName: fileNameFromKey(object.key),
        mimeType: null,
        sizeBytes: object.sizeBytes,
        updatedAt: object.lastModified ? object.lastModified.toISOString() : null,
        usageCount: 0,
      }));

    return {
      prefix,
      folders: listing.folders,
      files: [...dbFiles, ...unsynced],
    };
  }

  /**
   * Upserts `files` rows from a full bucket listing. Rows whose object is gone are
   * deleted only when unused; used rows are reported as `missingInUse`.
   */
  async sync(actor: MediaActor, body: { prefix: string }): Promise<MediaSyncResultDto> {
    const prefix = body.prefix === '' ? '' : folderPrefix(body.prefix);
    const objects = await this.deps.storage.listAll(prefix);
    const existing = await this.deps.repo.listUnderPrefix(prefix);
    const byKey = new Map(existing.map((row) => [row.objectKey ?? row.filePath, row]));
    const seen = new Set<string>();

    const result: MediaSyncResultDto = {
      prefix,
      scanned: objects.length,
      created: 0,
      updated: 0,
      removed: 0,
      missingInUse: 0,
      skipped: 0,
    };

    for (const object of objects) {
      if (getMediaKeyError(object.key) !== null) {
        result.skipped += 1;
        continue;
      }
      seen.add(object.key);
      const row = byKey.get(object.key);
      if (!row) {
        await this.deps.repo.insertFile({
          userId: actor.userId,
          fileName: fileNameFromKey(object.key),
          filePath: object.key,
          fileSizeBytes: object.sizeBytes,
          mimeType: mediaMimeFromKey(object.key),
          fileHash: object.etag,
          bucketName: this.deps.bucketName,
          objectKey: object.key,
        });
        result.created += 1;
        continue;
      }
      if (row.fileSizeBytes !== object.sizeBytes || (row.fileHash ?? '') !== object.etag) {
        await this.deps.repo.updateFile(row.fileId, {
          fileSizeBytes: object.sizeBytes,
          fileHash: object.etag,
        });
        result.updated += 1;
      }
    }

    for (const row of existing) {
      const key = row.objectKey ?? row.filePath;
      if (seen.has(key)) continue;
      const usages = await this.deps.repo.countUsages(row.fileId, key);
      if (usages > 0) {
        result.missingInUse += 1;
        continue;
      }
      await this.deps.repo.deleteFile(row.fileId);
      result.removed += 1;
    }

    logger.info({ ...result }, 'media sync completed');
    return result;
  }

  /** Presigned PUT for files up to 100 MB; multipart plan (64 MB parts) above that. */
  async initUpload(input: MediaUploadInitBodyDto): Promise<MediaUploadInitDto> {
    assertValidMediaKey(input.key);
    assertAllowedMediaUpload(input.contentType, input.sizeBytes);

    if (input.sizeBytes <= MEDIA_SINGLE_UPLOAD_MAX_BYTES) {
      const url = await this.deps.storage.presignPut(
        input.key,
        input.contentType,
        MEDIA_PUT_TTL_SECONDS,
      );
      return { mode: 'single', url, headers: { 'Content-Type': input.contentType } };
    }

    const uploadId = await this.deps.storage.createMultipartUpload(input.key, input.contentType);
    const partCount = Math.ceil(input.sizeBytes / MEDIA_MULTIPART_PART_SIZE);
    const parts: { partNumber: number; url: string }[] = [];
    for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
      const url = await this.deps.storage.presignUploadPart(
        input.key,
        uploadId,
        partNumber,
        MEDIA_PART_TTL_SECONDS,
      );
      parts.push({ partNumber, url });
    }
    return { mode: 'multipart', uploadId, partSize: MEDIA_MULTIPART_PART_SIZE, parts };
  }

  /** Finalises an upload: completes multipart when needed, HEADs the object and upserts its row. */
  async completeUpload(actor: MediaActor, input: MediaUploadCompleteInput): Promise<MediaFileDto> {
    assertValidMediaKey(input.key);

    if (input.uploadId) {
      if (!input.parts || input.parts.length === 0) {
        throw new BadRequestError('parts are required when uploadId is given.');
      }
      await this.deps.storage.completeMultipartUpload(input.key, input.uploadId, input.parts);
    }

    const head = await this.deps.storage.headObject(input.key);
    if (!head) {
      throw new NotFoundError('Uploaded object was not found.', [
        { code: ERROR_CODES.MEDIA_NOT_FOUND },
      ]);
    }
    const contentType = head.contentType ?? 'application/octet-stream';
    try {
      assertAllowedMediaUpload(contentType, head.sizeBytes);
    } catch (error) {
      const existing = await this.deps.repo.findByKey(input.key);
      if (!existing) {
        await this.deps.storage.deleteObject(input.key);
      } else {
        logger.warn(
          { key: input.key },
          'uploaded object failed validation; left in place because a row uses it',
        );
      }
      throw error;
    }

    const fileId = await this.deps.repo.transaction(async (tx) => {
      if (input.replaceFileId !== undefined) {
        const target = await this.deps.repo.findById(input.replaceFileId);
        if (!target) throw notFound();
        if (target.objectKey !== input.key) {
          throw new BadRequestError('Replacement key does not match the file being replaced.', [
            { code: ERROR_CODES.MEDIA_INVALID_KEY },
          ]);
        }
        await this.deps.repo.updateFile(
          target.fileId,
          { fileSizeBytes: head.sizeBytes, mimeType: contentType, fileHash: head.etag },
          tx,
        );
        return target.fileId;
      }

      const existing = await this.deps.repo.findByKey(input.key, tx);
      if (existing) {
        await this.deps.repo.updateFile(
          existing.fileId,
          { fileSizeBytes: head.sizeBytes, mimeType: contentType, fileHash: head.etag },
          tx,
        );
        return existing.fileId;
      }
      return this.deps.repo.insertFile(
        {
          userId: actor.userId,
          fileName: fileNameFromKey(input.key),
          filePath: input.key,
          fileSizeBytes: head.sizeBytes,
          mimeType: contentType,
          fileHash: head.etag,
          bucketName: this.deps.bucketName,
          objectKey: input.key,
        },
        tx,
      );
    });

    return this.getDto(fileId);
  }

  /** Renames by copy + delete in R2 and retargets the row and lesson video keys. */
  async rename(fileId: number, newKey: string): Promise<MediaFileDto> {
    const row = await this.requireRow(fileId);
    const oldKey = row.objectKey ?? row.filePath;
    assertValidMediaKey(newKey);
    if (newKey === oldKey) return this.getDto(fileId);

    if (await this.deps.repo.findByKey(newKey)) {
      throw new ConflictError('Another file already uses that key.', [
        { code: ERROR_CODES.MEDIA_INVALID_KEY },
      ]);
    }
    if (await this.deps.storage.headObject(newKey)) {
      throw new ConflictError('An object already exists at that key.', [
        { code: ERROR_CODES.MEDIA_INVALID_KEY },
      ]);
    }
    if (!(await this.deps.storage.headObject(oldKey))) {
      throw new NotFoundError('The stored object is missing; run a sync first.', [
        { code: ERROR_CODES.MEDIA_NOT_FOUND },
      ]);
    }

    await this.deps.storage.copyObject(oldKey, newKey);
    await this.deps.repo.transaction(async (tx) => {
      await this.deps.repo.updateFile(
        fileId,
        { objectKey: newKey, filePath: newKey, fileName: fileNameFromKey(newKey) },
        tx,
      );
      await this.deps.repo.retargetLessonVideoUrl(oldKey, newKey, tx);
    });
    try {
      await this.deps.storage.deleteObject(oldKey);
    } catch (error) {
      logger.warn({ err: error, key: oldKey }, 'old object could not be deleted after rename');
    }
    return this.getDto(fileId);
  }

  /**
   * Deletes a file. Without `force`, a file still used by content_resources or
   * lessons.video_url is refused with 409 MEDIA_IN_USE. With `force`, the usages
   * are detached in the same transaction before the object and row are removed.
   */
  async delete(
    fileId: number,
    force: boolean,
  ): Promise<{ fileId: number; key: string; detachedUsages: number }> {
    const row = await this.requireRow(fileId);
    const key = row.objectKey ?? row.filePath;
    const usages = await this.deps.repo.listUsages(fileId, key);
    if (usages.length > 0 && !force) {
      throw new ConflictError('This file is still in use.', [
        { code: ERROR_CODES.MEDIA_IN_USE, usages },
      ]);
    }

    await this.deps.repo.transaction(async (tx) => {
      await this.deps.repo.deleteContentResourcesForFile(fileId, tx);
      await this.deps.repo.clearLessonVideoUrl(key, tx);
      await this.deps.repo.deleteFile(fileId, tx);
    });
    try {
      await this.deps.storage.deleteObject(key);
    } catch (error) {
      // Rows are already gone; a later sync will not re-create it unless the object survives.
      logger.warn(
        { err: error, key },
        'object could not be deleted from storage after row removal',
      );
    }
    return { fileId, key, detachedUsages: usages.length };
  }

  async usage(fileId: number): Promise<MediaUsageDto[]> {
    const row = await this.requireRow(fileId);
    return this.deps.repo.listUsages(fileId, row.objectKey ?? row.filePath);
  }

  async previewUrl(fileId: number): Promise<{ url: string; expiresAt: string }> {
    const row = await this.requireRow(fileId);
    const url = await this.deps.storage.presignGet(
      row.objectKey ?? row.filePath,
      MEDIA_GET_TTL_SECONDS,
      row.mimeType,
    );
    return { url, expiresAt: new Date(Date.now() + MEDIA_GET_TTL_SECONDS * 1000).toISOString() };
  }

  private async requireRow(fileId: number): Promise<FileRow> {
    const row = await this.deps.repo.findById(fileId);
    if (!row) throw notFound();
    return row;
  }

  private async getDto(fileId: number): Promise<MediaFileDto> {
    const row = await this.requireRow(fileId);
    const key = row.objectKey ?? row.filePath;
    return toFileDto(row, await this.deps.repo.countUsages(fileId, key));
  }
}

export const mediaService = new MediaService();
