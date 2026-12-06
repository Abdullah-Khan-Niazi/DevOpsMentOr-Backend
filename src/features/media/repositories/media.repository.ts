import { and, asc, eq, like, sql } from 'drizzle-orm';
import { db } from '../../../app/database';
import {
  academyCourses,
  contentResources,
  files,
  labs,
  lessons,
  modules,
} from '../../../app/database/schema';
import type { MediaUsageDto } from '../dto/media.dto';

/** Transaction handle of the shared pool. */
export type MediaTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type FileRow = typeof files.$inferSelect;

export interface FileInsert {
  userId: number;
  fileName: string;
  filePath: string;
  fileSizeBytes: number | null;
  mimeType: string | null;
  fileHash: string | null;
  bucketName: string;
  objectKey: string;
}

export interface FileListFilter {
  prefix: string;
  q?: string;
  page: number;
  pageSize: number;
}

/** Escapes LIKE wildcards so a prefix or search term is matched literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Number of content_resources rows plus lessons pointing at the object key. */
const usageCountSql = (fileIdColumn: typeof files.fileId, keyColumn: typeof files.objectKey) =>
  sql<number>`((select count(*) from ${contentResources} where ${contentResources.fileId} = ${fileIdColumn}) + (select count(*) from ${lessons} where ${lessons.videoUrl} = ${keyColumn}))`.mapWith(
    Number,
  );

/**
 * Data access for the admin media manager: `files` rows with storage s3 plus the
 * two usage sources (content_resources and lessons.video_url).
 */
export class MediaRepository {
  transaction<T>(fn: (tx: MediaTx) => Promise<T>): Promise<T> {
    return db.transaction(fn);
  }

  async findById(fileId: number): Promise<FileRow | null> {
    const [row] = await db
      .select()
      .from(files)
      .where(and(eq(files.fileId, fileId), eq(files.storageType, 's3')))
      .limit(1);
    return row ?? null;
  }

  async findByKey(key: string, tx?: MediaTx): Promise<FileRow | null> {
    const [row] = await (tx ?? db)
      .select()
      .from(files)
      .where(and(eq(files.objectKey, key), eq(files.storageType, 's3')))
      .limit(1);
    return row ?? null;
  }

  async listPage(
    filter: FileListFilter,
  ): Promise<{ rows: { file: FileRow; usageCount: number }[]; total: number }> {
    const conditions = [eq(files.storageType, 's3')];
    if (filter.prefix) conditions.push(like(files.objectKey, `${escapeLike(filter.prefix)}%`));
    if (filter.q) conditions.push(like(files.fileName, `%${escapeLike(filter.q)}%`));
    const where = and(...conditions);

    const [rows, [totalRow]] = await Promise.all([
      db
        .select({ file: files, usageCount: usageCountSql(files.fileId, files.objectKey) })
        .from(files)
        .where(where)
        .orderBy(asc(files.objectKey))
        .limit(filter.pageSize)
        .offset((filter.page - 1) * filter.pageSize),
      db
        .select({ total: sql<number>`count(*)`.mapWith(Number) })
        .from(files)
        .where(where),
    ]);
    return { rows, total: totalRow?.total ?? 0 };
  }

  /** Every s3 row whose key starts with `prefix` (used for folder views and sync). */
  async listUnderPrefix(prefix: string): Promise<FileRow[]> {
    const conditions = [eq(files.storageType, 's3')];
    if (prefix) conditions.push(like(files.objectKey, `${escapeLike(prefix)}%`));
    return db
      .select()
      .from(files)
      .where(and(...conditions));
  }

  async countUsages(fileId: number, key: string): Promise<number> {
    const [resourceRow] = await db
      .select({ total: sql<number>`count(*)`.mapWith(Number) })
      .from(contentResources)
      .where(eq(contentResources.fileId, fileId));
    const [lessonRow] = await db
      .select({ total: sql<number>`count(*)`.mapWith(Number) })
      .from(lessons)
      .where(eq(lessons.videoUrl, key));
    return (resourceRow?.total ?? 0) + (lessonRow?.total ?? 0);
  }

  async listUsages(fileId: number, key: string): Promise<MediaUsageDto[]> {
    const resourceRows = await db
      .select({
        ownerType: contentResources.ownerType,
        ownerId: contentResources.ownerId,
        role: contentResources.role,
        ownerTitle: sql<
          string | null
        >`coalesce(${academyCourses.title}, ${modules.title}, ${labs.labName})`,
      })
      .from(contentResources)
      .leftJoin(
        academyCourses,
        and(
          eq(contentResources.ownerType, 'course'),
          eq(academyCourses.courseId, contentResources.ownerId),
        ),
      )
      .leftJoin(
        modules,
        and(
          eq(contentResources.ownerType, 'module'),
          eq(modules.moduleId, contentResources.ownerId),
        ),
      )
      .leftJoin(
        labs,
        and(eq(contentResources.ownerType, 'lab'), eq(labs.labId, contentResources.ownerId)),
      )
      .where(eq(contentResources.fileId, fileId))
      .orderBy(asc(contentResources.ownerType), asc(contentResources.ownerId));

    const lessonRows = await db
      .select({ ownerId: lessons.lessonId, ownerTitle: lessons.title })
      .from(lessons)
      .where(eq(lessons.videoUrl, key))
      .orderBy(asc(lessons.lessonId));

    return [
      ...resourceRows.map((row) => ({
        ownerType: row.ownerType,
        ownerId: row.ownerId,
        ownerTitle: row.ownerTitle,
        role: row.role,
      })),
      ...lessonRows.map((row) => ({
        ownerType: 'lesson' as const,
        ownerId: row.ownerId,
        ownerTitle: row.ownerTitle,
        role: 'video' as const,
      })),
    ];
  }

  async insertFile(values: FileInsert, tx?: MediaTx): Promise<number> {
    const [result] = await (tx ?? db).insert(files).values({
      userId: values.userId,
      fileName: values.fileName,
      filePath: values.filePath,
      fileSizeBytes: values.fileSizeBytes,
      mimeType: values.mimeType,
      fileHash: values.fileHash,
      storageType: 's3',
      bucketName: values.bucketName,
      objectKey: values.objectKey,
      isPublic: false,
    });
    return result.insertId;
  }

  async updateFile(
    fileId: number,
    values: Partial<
      Pick<
        FileInsert,
        'fileName' | 'filePath' | 'fileSizeBytes' | 'mimeType' | 'fileHash' | 'objectKey'
      >
    >,
    tx?: MediaTx,
  ): Promise<void> {
    await (tx ?? db).update(files).set(values).where(eq(files.fileId, fileId));
  }

  async deleteFile(fileId: number, tx?: MediaTx): Promise<void> {
    await (tx ?? db).delete(files).where(eq(files.fileId, fileId));
  }

  async deleteContentResourcesForFile(fileId: number, tx?: MediaTx): Promise<void> {
    await (tx ?? db).delete(contentResources).where(eq(contentResources.fileId, fileId));
  }

  async clearLessonVideoUrl(key: string, tx?: MediaTx): Promise<void> {
    await (tx ?? db).update(lessons).set({ videoUrl: null }).where(eq(lessons.videoUrl, key));
  }

  async retargetLessonVideoUrl(fromKey: string, toKey: string, tx?: MediaTx): Promise<void> {
    await (tx ?? db).update(lessons).set({ videoUrl: toKey }).where(eq(lessons.videoUrl, fromKey));
  }
}

export const mediaRepository = new MediaRepository();
