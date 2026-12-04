import { redisClient } from '../../../app/cache/redis';
import { logger } from '../../../shared/logger';
import {
  publicCurriculumRepository,
  type PublicCurriculumRepository,
} from '../repositories/public-curriculum.repository';

export const PUBLIC_CURRICULUM_CACHE_KEY = 'curriculum:public:v1';
export const PUBLIC_CURRICULUM_TTL_SECONDS = 300;
const LAB_PREVIEW_LIMIT = 4;

export interface PublicModule {
  order: number;
  slug: string;
  title: string;
  summary: string;
  difficulty: string;
  estimatedHours: number;
  outcomes: string[];
  counts: { lessons: number; labs: number; quizzes: number };
  labTitles: string[];
}

export interface PublicTrack {
  slug: string;
  name: string;
  description: string;
  modules: PublicModule[];
}

export interface PublicCurriculum {
  tracks: PublicTrack[];
}

interface CacheLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
}

/** Public, read-only curriculum catalog (tracks and their published modules), cached in Redis. */
export class PublicCurriculumService {
  constructor(
    private readonly repo: Pick<
      PublicCurriculumRepository,
      'listActiveTracks' | 'listTrackCourses' | 'countItems' | 'listLabTitles'
    > = publicCurriculumRepository,
    private readonly cache: CacheLike = redisClient,
  ) {}

  async getCurriculum(): Promise<PublicCurriculum> {
    try {
      const cached = await this.cache.get(PUBLIC_CURRICULUM_CACHE_KEY);
      if (cached) return JSON.parse(cached) as PublicCurriculum;
    } catch (err) {
      logger.warn({ err }, 'Public curriculum cache read failed');
    }

    const data = await this.build();

    try {
      await this.cache.set(
        PUBLIC_CURRICULUM_CACHE_KEY,
        JSON.stringify(data),
        'EX',
        PUBLIC_CURRICULUM_TTL_SECONDS,
      );
    } catch (err) {
      logger.warn({ err }, 'Public curriculum cache write failed');
    }
    return data;
  }

  private async build(): Promise<PublicCurriculum> {
    const trackRows = await this.repo.listActiveTracks();
    const courseRows = await this.repo.listTrackCourses(trackRows.map((t) => t.trackId));
    const courseIds = [...new Set(courseRows.map((c) => c.courseId))];
    const [counts, labRows] = await Promise.all([
      this.repo.countItems(courseIds),
      this.repo.listLabTitles(courseIds),
    ]);

    const countFor = (courseId: number, kind: string): number =>
      counts.find((c) => c.courseId === courseId && c.contentType === kind)?.total ?? 0;

    const result: PublicTrack[] = trackRows
      .map((track) => {
        const mods: PublicModule[] = courseRows
          .filter((c) => c.trackId === track.trackId)
          .map((course, index) => {
            const labs = countFor(course.courseId, 'lab');
            const quizzes = countFor(course.courseId, 'quiz');
            const total = counts
              .filter((c) => c.courseId === course.courseId)
              .reduce((sum, c) => sum + c.total, 0);
            return {
              order: index + 1,
              slug: course.slug,
              title: course.title,
              summary: course.description ?? '',
              difficulty: course.difficulty,
              estimatedHours: course.estimatedHours,
              outcomes: course.learningObjectives ?? [],
              counts: { lessons: total - labs - quizzes, labs, quizzes },
              labTitles: labRows
                .filter((l) => l.courseId === course.courseId)
                .slice(0, LAB_PREVIEW_LIMIT)
                .map((l) => l.title),
            };
          });
        return {
          slug: track.slug,
          name: track.name,
          description: track.description ?? '',
          modules: mods,
        };
      })
      .filter((track) => track.modules.length > 0);

    return { tracks: result };
  }
}

export const publicCurriculumService = new PublicCurriculumService();
