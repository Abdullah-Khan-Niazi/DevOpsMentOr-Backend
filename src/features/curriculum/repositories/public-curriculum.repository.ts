import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../../app/database';
import {
  academyCourses,
  difficultyLevels,
  labs,
  lessons,
  modules,
  trackContent,
  tracks,
} from '../../../app/database/schema';

export interface PublicTrackRow {
  trackId: number;
  slug: string;
  name: string;
  description: string | null;
}

export interface PublicTrackCourseRow {
  trackId: number;
  displayOrder: number;
  courseId: number;
  slug: string;
  title: string;
  description: string | null;
  difficulty: string;
  estimatedHours: number;
  learningObjectives: string[] | null;
}

export interface PublicItemCountRow {
  courseId: number;
  contentType: 'text' | 'video' | 'interactive' | 'lab' | 'quiz';
  total: number;
}

export interface PublicLabRow {
  courseId: number;
  title: string;
}

/** Read-only queries behind the public curriculum endpoint (published content only). */
export class PublicCurriculumRepository {
  async listActiveTracks(): Promise<PublicTrackRow[]> {
    return db
      .select({
        trackId: tracks.trackId,
        slug: tracks.slug,
        name: tracks.trackName,
        description: tracks.description,
      })
      .from(tracks)
      .where(eq(tracks.isActive, true))
      .orderBy(asc(tracks.trackId));
  }

  async listTrackCourses(trackIds: number[]): Promise<PublicTrackCourseRow[]> {
    if (trackIds.length === 0) return [];
    return db
      .select({
        trackId: trackContent.trackId,
        displayOrder: trackContent.displayOrder,
        courseId: academyCourses.courseId,
        slug: academyCourses.slug,
        title: academyCourses.title,
        description: academyCourses.description,
        difficulty: difficultyLevels.name,
        estimatedHours: academyCourses.estimatedHours,
        learningObjectives: academyCourses.learningObjectives,
      })
      .from(trackContent)
      .innerJoin(academyCourses, eq(academyCourses.courseId, trackContent.contentId))
      .innerJoin(difficultyLevels, eq(difficultyLevels.difficultyId, academyCourses.difficultyId))
      .where(
        and(
          inArray(trackContent.trackId, trackIds),
          eq(trackContent.contentType, 'course'),
          eq(academyCourses.isPublished, true),
        ),
      )
      .orderBy(asc(trackContent.trackId), asc(trackContent.displayOrder), asc(academyCourses.courseId));
  }

  /** Published item counts per course and kind (lab and quiz items live on the lessons spine). */
  async countItems(courseIds: number[]): Promise<PublicItemCountRow[]> {
    if (courseIds.length === 0) return [];
    const rows = await db
      .select({
        courseId: modules.courseId,
        contentType: lessons.contentType,
        total: sql<number>`count(*)`,
      })
      .from(lessons)
      .innerJoin(modules, eq(modules.moduleId, lessons.moduleId))
      .where(
        and(
          inArray(modules.courseId, courseIds),
          eq(modules.isPublished, true),
          eq(lessons.isPublished, true),
        ),
      )
      .groupBy(modules.courseId, lessons.contentType);
    return rows.map((row) => ({ ...row, total: Number(row.total) }));
  }

  /** Lab titles in curriculum order. */
  async listLabTitles(courseIds: number[]): Promise<PublicLabRow[]> {
    if (courseIds.length === 0) return [];
    return db
      .select({ courseId: modules.courseId, title: labs.labName })
      .from(lessons)
      .innerJoin(modules, eq(modules.moduleId, lessons.moduleId))
      .innerJoin(labs, eq(labs.labId, lessons.labId))
      .where(
        and(
          inArray(modules.courseId, courseIds),
          eq(modules.isPublished, true),
          eq(lessons.isPublished, true),
          eq(lessons.contentType, 'lab'),
        ),
      )
      .orderBy(asc(modules.moduleOrder), asc(lessons.lessonOrder));
  }
}

export const publicCurriculumRepository = new PublicCurriculumRepository();
