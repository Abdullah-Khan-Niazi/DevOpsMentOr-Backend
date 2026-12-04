import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/app/cache/redis', () => ({ redisClient: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../../src/app/database', () => ({ db: {} }));

import {
  PUBLIC_CURRICULUM_CACHE_KEY,
  PublicCurriculumService,
} from '../../../src/features/curriculum/services/PublicCurriculumService';

function makeRepo() {
  return {
    listActiveTracks: vi.fn(async () => [
      { trackId: 1, slug: 'devops', name: 'DevOps', description: null },
      { trackId: 2, slug: 'empty', name: 'Empty', description: 'x' },
    ]),
    listTrackCourses: vi.fn(async () => [
      {
        trackId: 1, displayOrder: 1, courseId: 10, slug: 'C01', title: 'Linux', description: 'Servers',
        difficulty: 'Beginner', estimatedHours: 6, learningObjectives: ['Use the shell'],
      },
    ]),
    countItems: vi.fn(async () => [
      { courseId: 10, contentType: 'text' as const, total: 3 },
      { courseId: 10, contentType: 'lab' as const, total: 2 },
      { courseId: 10, contentType: 'quiz' as const, total: 1 },
    ]),
    listLabTitles: vi.fn(async () => [
      { courseId: 10, title: 'Lab A' },
      { courseId: 10, title: 'Lab B' },
    ]),
  };
}

describe('PublicCurriculumService', () => {
  it('builds tracks with module counts and caches the result', async () => {
    const repo = makeRepo();
    const cache = { get: vi.fn(async () => null), set: vi.fn(async () => 'OK') };
    const data = await new PublicCurriculumService(repo, cache).getCurriculum();

    expect(data.tracks).toHaveLength(1);
    expect(data.tracks[0].modules[0]).toMatchObject({
      order: 1, slug: 'C01', difficulty: 'Beginner', estimatedHours: 6,
      counts: { lessons: 3, labs: 2, quizzes: 1 }, labTitles: ['Lab A', 'Lab B'], outcomes: ['Use the shell'],
    });
    expect(cache.set).toHaveBeenCalledWith(PUBLIC_CURRICULUM_CACHE_KEY, expect.any(String), 'EX', 300);
  });

  it('serves from cache without touching the repository', async () => {
    const repo = makeRepo();
    const cache = { get: vi.fn(async () => JSON.stringify({ tracks: [] })), set: vi.fn() };
    const data = await new PublicCurriculumService(repo, cache).getCurriculum();
    expect(data).toEqual({ tracks: [] });
    expect(repo.listActiveTracks).not.toHaveBeenCalled();
  });

  it('falls back to the database when the cache fails', async () => {
    const repo = makeRepo();
    const cache = { get: vi.fn(async () => { throw new Error('down'); }), set: vi.fn(async () => { throw new Error('down'); }) };
    const data = await new PublicCurriculumService(repo, cache).getCurriculum();
    expect(data.tracks).toHaveLength(1);
  });
});
