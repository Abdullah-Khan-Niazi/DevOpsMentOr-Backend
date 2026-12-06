import { and, asc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '../../../app/database';
import {
  academyCourses,
  contentResources,
  files,
  labs,
  lessons,
  modules,
} from '../../../app/database/schema';

/** Transaction handle (same alias as the curriculum repository). */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The shared pool handle or a transaction handle. */
export type DbOrTx = typeof db | Tx;

export type ContentOwnerType = 'course' | 'module' | 'lab';
export type ContentRole = 'deck' | 'video' | 'attachment';

/** A content resource joined with its stored file row. */
export interface ContentResourceRow {
  resourceId: number;
  ownerType: ContentOwnerType;
  ownerId: number;
  role: ContentRole;
  title: string | null;
  sortOrder: number;
  fileId: number;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
  objectKey: string | null;
  storageType: 'local' | 's3' | 'azure' | 'gcs';
}

/** Learner view of a course resource: the resource row plus the module title for module-owned rows. */
export interface CourseResourceRow extends ContentResourceRow {
  moduleTitle: string | null;
  moduleOrder: number | null;
}

export interface StoredFileRow {
  fileId: number;
  fileName: string;
  mimeType: string | null;
  storageType: 'local' | 's3' | 'azure' | 'gcs';
  objectKey: string | null;
}

export interface InsertContentResourceInput {
  ownerType: ContentOwnerType;
  ownerId: number;
  fileId: number;
  role: ContentRole;
  title: string;
  sortOrder: number;
}

const resourceSelect = {
  resourceId: contentResources.resourceId,
  ownerType: contentResources.ownerType,
  ownerId: contentResources.ownerId,
  role: contentResources.role,
  title: contentResources.title,
  sortOrder: contentResources.sortOrder,
  fileId: files.fileId,
  fileName: files.fileName,
  mimeType: files.mimeType,
  sizeBytes: files.fileSizeBytes,
  objectKey: files.objectKey,
  storageType: files.storageType,
};

/** Data access for `content_resources` and the rows it points at (`files`, `labs`, `lessons`). */
export class ContentResourceRepository {
  /** Whether a course, module or lab with this id exists. */
  async ownerExists(ownerType: ContentOwnerType, ownerId: number, tx: DbOrTx = db): Promise<boolean> {
    if (ownerType === 'course') {
      const rows = await tx
        .select({ id: academyCourses.courseId })
        .from(academyCourses)
        .where(eq(academyCourses.courseId, ownerId))
        .limit(1);
      return rows.length > 0;
    }
    if (ownerType === 'module') {
      const rows = await tx
        .select({ id: modules.moduleId })
        .from(modules)
        .where(eq(modules.moduleId, ownerId))
        .limit(1);
      return rows.length > 0;
    }
    const rows = await tx.select({ id: labs.labId }).from(labs).where(eq(labs.labId, ownerId)).limit(1);
    return rows.length > 0;
  }

  async findFileById(fileId: number, tx: DbOrTx = db): Promise<StoredFileRow | null> {
    const rows = await tx
      .select({
        fileId: files.fileId,
        fileName: files.fileName,
        mimeType: files.mimeType,
        storageType: files.storageType,
        objectKey: files.objectKey,
      })
      .from(files)
      .where(eq(files.fileId, fileId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findResourceByOwnerFile(
    ownerType: ContentOwnerType,
    ownerId: number,
    fileId: number,
    tx: DbOrTx = db,
  ): Promise<ContentResourceRow | null> {
    const rows = await tx
      .select(resourceSelect)
      .from(contentResources)
      .innerJoin(files, eq(files.fileId, contentResources.fileId))
      .where(
        and(
          eq(contentResources.ownerType, ownerType),
          eq(contentResources.ownerId, ownerId),
          eq(contentResources.fileId, fileId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** The deck row owned by one course, module or lab, or null. */
  async findDeckRow(
    ownerType: ContentOwnerType,
    ownerId: number,
    tx: DbOrTx = db,
  ): Promise<ContentResourceRow | null> {
    const rows = await tx
      .select(resourceSelect)
      .from(contentResources)
      .innerJoin(files, eq(files.fileId, contentResources.fileId))
      .where(
        and(
          eq(contentResources.ownerType, ownerType),
          eq(contentResources.ownerId, ownerId),
          eq(contentResources.role, 'deck'),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async countDecks(ownerType: ContentOwnerType, ownerId: number, tx: DbOrTx = db): Promise<number> {
    const rows = await tx
      .select({ resourceId: contentResources.resourceId })
      .from(contentResources)
      .where(
        and(
          eq(contentResources.ownerType, ownerType),
          eq(contentResources.ownerId, ownerId),
          eq(contentResources.role, 'deck'),
        ),
      );
    return rows.length;
  }

  async insertResource(input: InsertContentResourceInput, tx: DbOrTx = db): Promise<number> {
    const inserted = await tx.insert(contentResources).values({
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      fileId: input.fileId,
      role: input.role,
      title: input.title,
      sortOrder: input.sortOrder,
    });
    const id = inserted[0]?.insertId;
    if (!id) {
      throw new Error('content_resources insert returned no id');
    }
    return id;
  }

  async findResourceById(resourceId: number, tx: DbOrTx = db): Promise<ContentResourceRow | null> {
    const rows = await tx
      .select(resourceSelect)
      .from(contentResources)
      .innerJoin(files, eq(files.fileId, contentResources.fileId))
      .where(eq(contentResources.resourceId, resourceId))
      .limit(1);
    return rows[0] ?? null;
  }

  async listByOwner(
    ownerType: ContentOwnerType,
    ownerId: number,
    tx: DbOrTx = db,
  ): Promise<ContentResourceRow[]> {
    return tx
      .select(resourceSelect)
      .from(contentResources)
      .innerJoin(files, eq(files.fileId, contentResources.fileId))
      .where(and(eq(contentResources.ownerType, ownerType), eq(contentResources.ownerId, ownerId)))
      .orderBy(asc(contentResources.sortOrder), asc(contentResources.resourceId));
  }

  async updateResource(resourceId: number, fields: Partial<{ title: string; sortOrder: number }>, tx: DbOrTx = db): Promise<void> {
    await tx.update(contentResources).set(fields).where(eq(contentResources.resourceId, resourceId));
  }

  async deleteResource(resourceId: number, tx: DbOrTx = db): Promise<void> {
    await tx.delete(contentResources).where(eq(contentResources.resourceId, resourceId));
  }

  async deleteByOwner(ownerType: ContentOwnerType, ownerId: number, tx: DbOrTx = db): Promise<void> {
    await tx
      .delete(contentResources)
      .where(and(eq(contentResources.ownerType, ownerType), eq(contentResources.ownerId, ownerId)));
  }

  /** Deck rows of the given modules (one optional deck per module). */
  async listModuleDeckRows(moduleIds: number[], tx: DbOrTx = db): Promise<ContentResourceRow[]> {
    if (moduleIds.length === 0) return [];
    return tx
      .select(resourceSelect)
      .from(contentResources)
      .innerJoin(files, eq(files.fileId, contentResources.fileId))
      .where(
        and(
          eq(contentResources.ownerType, 'module'),
          eq(contentResources.role, 'deck'),
          inArray(contentResources.ownerId, moduleIds),
        ),
      );
  }

  /**
   * Every resource a learner may see for a course: rows owned by the course and
   * rows owned by its published modules. Module title is attached for module rows.
   */
  async listCourseResourceRows(courseId: number, tx: DbOrTx = db): Promise<CourseResourceRow[]> {
    return tx
      .select({ ...resourceSelect, moduleTitle: modules.title, moduleOrder: modules.moduleOrder })
      .from(contentResources)
      .innerJoin(files, eq(files.fileId, contentResources.fileId))
      .leftJoin(
        modules,
        and(
          eq(contentResources.ownerType, 'module'),
          eq(modules.moduleId, contentResources.ownerId),
          eq(modules.courseId, courseId),
          eq(modules.isPublished, true),
        ),
      )
      .where(
        or(
          and(eq(contentResources.ownerType, 'course'), eq(contentResources.ownerId, courseId)),
          and(eq(contentResources.ownerType, 'module'), isNotNull(modules.moduleId)),
        ),
      );
  }

  /** Lab-owned walkthrough markdown (null when the lab does not exist). */
  async findLabWalkthrough(labId: number, tx: DbOrTx = db): Promise<{ walkthroughMd: string | null } | null> {
    const rows = await tx
      .select({ walkthroughMd: labs.walkthroughMd })
      .from(labs)
      .where(eq(labs.labId, labId))
      .limit(1);
    return rows[0] ?? null;
  }

  /** Modules a lab is attached to (through its lesson rows), with their course, in attachment order. */
  async listLabModules(labId: number, tx: DbOrTx = db): Promise<Array<{ moduleId: number; courseId: number }>> {
    return tx
      .select({ moduleId: modules.moduleId, courseId: modules.courseId })
      .from(lessons)
      .innerJoin(modules, eq(modules.moduleId, lessons.moduleId))
      .where(eq(lessons.labId, labId))
      .orderBy(asc(lessons.lessonId));
  }

  /** Module ids of a course (all states), used to clean up module-owned resources with the course. */
  async listModuleIdsByCourse(courseId: number, tx: DbOrTx = db): Promise<number[]> {
    const rows = await tx
      .select({ moduleId: modules.moduleId })
      .from(modules)
      .where(eq(modules.courseId, courseId));
    return rows.map((row) => row.moduleId);
  }
}

export const contentResourceRepository = new ContentResourceRepository();
