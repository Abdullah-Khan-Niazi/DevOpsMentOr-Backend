import { db } from '../../../app/database';
import { ConflictError, ERROR_CODES, NotFoundError } from '../../../shared/errors';
import { logger } from '../../../shared/logger';
import { isR2Configured, presignR2Object } from '../../media/adapters/r2.client';
import type {
  ContentOwnerTypeDto,
  ContentResourceDto,
  ContentResourceRoleDto,
  CourseLearnerResourceDto,
  CourseLearnerResourcesDto,
  LabResourcesDto,
} from '../dto/content.dto';
import {
  contentResourceRepository,
  type ContentOwnerType,
  type ContentResourceRepository,
  type ContentResourceRow,
  type CourseResourceRow,
  type DbOrTx,
} from '../repositories/content-resource.repository';

/** Presigned resource URLs stay valid across long lab workspace sessions. */
export const RESOURCE_URL_TTL_SECONDS = 3600;

export interface AttachResourceInput {
  fileId: number;
  role: ContentResourceRoleDto;
  title?: string;
  sortOrder?: number;
}

export interface UpdateResourceInput {
  title?: string;
  sortOrder?: number;
}

export interface ContentResourceServiceDeps {
  repo: ContentResourceRepository;
  r2: {
    isConfigured: () => boolean;
    presign: (
      key: string,
      ttlSeconds: number,
      disposition: 'inline' | 'attachment',
      contentType?: string,
    ) => Promise<string>;
  };
  now: () => Date;
}

function defaultDeps(): ContentResourceServiceDeps {
  return {
    repo: contentResourceRepository,
    r2: { isConfigured: isR2Configured, presign: presignR2Object },
    now: () => new Date(),
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

function ownerNotFound(ownerType: ContentOwnerType): NotFoundError {
  if (ownerType === 'course') {
    return new NotFoundError('Course not found.', [{ code: ERROR_CODES.COURSE_NOT_FOUND }]);
  }
  if (ownerType === 'lab') {
    return new NotFoundError('Lab not found.', [{ code: ERROR_CODES.LAB_NOT_FOUND }]);
  }
  return new NotFoundError('Module not found.');
}

function resourceNotFound(): NotFoundError {
  return new NotFoundError('Resource not found.', [{ code: ERROR_CODES.RESOURCE_NOT_FOUND }]);
}

export function toContentResourceDto(row: ContentResourceRow): ContentResourceDto {
  return {
    resourceId: row.resourceId,
    role: row.role,
    title: row.title ?? row.fileName,
    sortOrder: row.sortOrder,
    file: {
      fileId: row.fileId,
      key: row.objectKey,
      fileName: row.fileName,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
    },
  };
}

/** Learner ordering: course rows before module rows, course decks first, then the author's sort order. */
const ROLE_RANK: Record<ContentResourceRoleDto, number> = { deck: 0, video: 1, attachment: 2 };

function compareLearnerRows(a: CourseResourceRow, b: CourseResourceRow): number {
  const scopeA = a.ownerType === 'course' ? 0 : 1;
  const scopeB = b.ownerType === 'course' ? 0 : 1;
  return (
    scopeA - scopeB
    || (a.moduleOrder ?? 0) - (b.moduleOrder ?? 0)
    || ROLE_RANK[a.role] - ROLE_RANK[b.role]
    || a.sortOrder - b.sortOrder
    || a.resourceId - b.resourceId
  );
}

/**
 * Owner-scoped content resources (decks, videos, attachments) of courses, modules and labs,
 * plus the lookups that other features need: the lab deck resolver (lab > module > course),
 * presigned module deck URLs and the learner course resource list.
 */
export class ContentResourceService {
  constructor(private readonly deps: ContentResourceServiceDeps = defaultDeps()) {}

  /** Resources attached to one owner, in sort order (`GET …/:ownerType/:ownerId/resources`). */
  async listForOwner(ownerType: ContentOwnerType, ownerId: number): Promise<ContentResourceDto[]> {
    await this.requireOwner(ownerType, ownerId);
    const rows = await this.deps.repo.listByOwner(ownerType, ownerId);
    return rows.map(toContentResourceDto);
  }

  /** Attaches a stored S3 file to an owner once (`POST …/resources`). At most one deck per owner. */
  async attach(
    ownerType: ContentOwnerType,
    ownerId: number,
    input: AttachResourceInput,
  ): Promise<ContentResourceDto> {
    await this.requireOwner(ownerType, ownerId);
    const file = await this.deps.repo.findFileById(input.fileId);
    if (!file || file.storageType !== 's3') {
      throw new NotFoundError('File not found.', [{ code: ERROR_CODES.MEDIA_NOT_FOUND }]);
    }
    if (await this.deps.repo.findResourceByOwnerFile(ownerType, ownerId, input.fileId)) {
      throw this.resourceExists();
    }
    if (input.role === 'deck' && (await this.deps.repo.countDecks(ownerType, ownerId)) > 0) {
      throw new ConflictError('This already has a deck. Remove it before attaching another one.', [
        { code: ERROR_CODES.DECK_EXISTS },
      ]);
    }

    let resourceId: number;
    try {
      resourceId = await this.deps.repo.insertResource({
        ownerType,
        ownerId,
        fileId: input.fileId,
        role: input.role,
        title: input.title ?? file.fileName,
        sortOrder: input.sortOrder ?? 0,
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw this.resourceExists();
      }
      throw error;
    }
    const row = await this.deps.repo.findResourceById(resourceId);
    if (!row) {
      throw resourceNotFound();
    }
    return toContentResourceDto(row);
  }

  /** Edits the title or sort order of an attached resource (`PATCH /admin/curriculum/resources/:id`). */
  async update(resourceId: number, input: UpdateResourceInput): Promise<ContentResourceDto> {
    const existing = await this.deps.repo.findResourceById(resourceId);
    if (!existing) {
      throw resourceNotFound();
    }
    const patch: { title?: string; sortOrder?: number } = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.sortOrder !== undefined) patch.sortOrder = input.sortOrder;
    if (Object.keys(patch).length > 0) {
      await this.deps.repo.updateResource(resourceId, patch);
    }
    const row = await this.deps.repo.findResourceById(resourceId);
    if (!row) {
      throw resourceNotFound();
    }
    return toContentResourceDto(row);
  }

  /** Detaches a resource. The stored file itself is kept (managed by the media feature). */
  async remove(resourceId: number): Promise<void> {
    const existing = await this.deps.repo.findResourceById(resourceId);
    if (!existing) {
      throw resourceNotFound();
    }
    await this.deps.repo.deleteResource(resourceId);
  }

  /**
   * Resolves the deck of a lab: its own deck, else the deck of the first module it
   * sits in, else the course deck of those modules. Also reports whether the lab has
   * a walkthrough. Never throws for a missing lab; it reports no deck instead.
   */
  async resolveLabResources(labId: number): Promise<LabResourcesDto> {
    const lab = await this.deps.repo.findLabWalkthrough(labId);
    const hasWalkthrough = Boolean(lab?.walkthroughMd && lab.walkthroughMd.trim().length > 0);

    const own = await this.deps.repo.findDeckRow('lab', labId);
    if (own) {
      return { deck: toDeck(own, 'lab'), hasWalkthrough };
    }

    const placements = await this.deps.repo.listLabModules(labId);
    for (const placement of placements) {
      const row = await this.deps.repo.findDeckRow('module', placement.moduleId);
      if (row) {
        return { deck: toDeck(row, 'module'), hasWalkthrough };
      }
    }
    const courseIds = [...new Set(placements.map((placement) => placement.courseId))];
    for (const courseId of courseIds) {
      const row = await this.deps.repo.findDeckRow('course', courseId);
      if (row) {
        return { deck: toDeck(row, 'course'), hasWalkthrough };
      }
    }
    return { deck: null, hasWalkthrough };
  }

  /**
   * Presigned inline GET for a stored file (a lab deck, for example). Null when the
   * file has no R2 key. Presign failures throw the media "unavailable" error.
   */
  async presignFile(fileId: number, contentType?: string): Promise<string | null> {
    const file = await this.deps.repo.findFileById(fileId);
    if (!file || file.storageType !== 's3' || !file.objectKey) {
      return null;
    }
    return this.deps.r2.presign(file.objectKey, RESOURCE_URL_TTL_SECONDS, 'inline', contentType);
  }

  /** Presigned inline URLs of the module decks, keyed by module id. Modules without a deck are absent. */
  async moduleDeckUrls(moduleIds: number[]): Promise<Map<number, string>> {
    const urls = new Map<number, string>();
    if (moduleIds.length === 0 || !this.deps.r2.isConfigured()) {
      return urls;
    }
    const rows = await this.deps.repo.listModuleDeckRows(moduleIds);
    await Promise.all(
      rows.map(async (row) => {
        if (!row.objectKey) return;
        try {
          const url = await this.deps.r2.presign(row.objectKey, RESOURCE_URL_TTL_SECONDS, 'inline', row.mimeType ?? undefined);
          urls.set(row.ownerId, url);
        } catch (error) {
          logger.warn({ err: error, fileId: row.fileId }, 'Module deck presign failed; omitting deck URL');
        }
      }),
    );
    return urls;
  }

  /**
   * Learner course resources: course-owned rows and rows of published modules, de-duplicated
   * by file (first occurrence wins), with presigned view and download URLs. Access is checked
   * by the caller.
   */
  async listCourseLearnerResources(courseId: number): Promise<CourseLearnerResourcesDto> {
    if (!this.deps.r2.isConfigured()) {
      return { courseId, resources: [] };
    }
    const rows = [...(await this.deps.repo.listCourseResourceRows(courseId))].sort(compareLearnerRows);
    const expiresAt = new Date(this.deps.now().getTime() + RESOURCE_URL_TTL_SECONDS * 1000).toISOString();
    const seen = new Set<number>();
    const resources: CourseLearnerResourceDto[] = [];

    for (const row of rows) {
      if (seen.has(row.fileId) || !row.objectKey) continue;
      seen.add(row.fileId);
      try {
        const contentType = row.mimeType ?? undefined;
        const [url, downloadUrl] = await Promise.all([
          this.deps.r2.presign(row.objectKey, RESOURCE_URL_TTL_SECONDS, 'inline', contentType),
          this.deps.r2.presign(row.objectKey, RESOURCE_URL_TTL_SECONDS, 'attachment', contentType),
        ]);
        const isModule = row.ownerType === 'module';
        resources.push({
          fileId: row.fileId,
          role: row.role,
          scope: isModule ? 'module' : 'course',
          moduleId: isModule ? row.ownerId : null,
          moduleTitle: isModule ? row.moduleTitle : null,
          title: row.title ?? row.fileName,
          fileName: row.fileName,
          mimeType: row.mimeType,
          url,
          downloadUrl,
          expiresAt,
        });
      } catch (error) {
        logger.warn({ err: error, fileId: row.fileId }, 'Course resource presign failed; skipping');
      }
    }
    return { courseId, resources };
  }

  private async requireOwner(ownerType: ContentOwnerType, ownerId: number): Promise<void> {
    if (!(await this.deps.repo.ownerExists(ownerType, ownerId))) {
      throw ownerNotFound(ownerType);
    }
  }

  private resourceExists(): ConflictError {
    return new ConflictError('This file is already attached here.', [{ code: ERROR_CODES.RESOURCE_EXISTS }]);
  }
}

function toDeck(row: ContentResourceRow, source: 'lab' | 'module' | 'course') {
  return { fileId: row.fileId, title: row.title ?? row.fileName, source };
}

export const contentResourceService = new ContentResourceService();

/**
 * Removes every resource attached to an owner, inside the caller's transaction. Deleting a
 * course also removes the resources of its modules, since module ids have no foreign key.
 */
export async function deleteResourcesForOwner(
  ownerType: ContentOwnerTypeDto,
  ownerId: number,
  tx: DbOrTx = db,
): Promise<void> {
  if (ownerType === 'course') {
    const moduleIds = await contentResourceRepository.listModuleIdsByCourse(ownerId, tx);
    for (const moduleId of moduleIds) {
      await contentResourceRepository.deleteByOwner('module', moduleId, tx);
    }
  }
  await contentResourceRepository.deleteByOwner(ownerType, ownerId, tx);
}
