import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { errorMiddleware } from '../../../src/shared/middleware';

vi.mock('../../../src/shared/middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/middleware')>();
  return {
    ...actual,
    rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    authenticate: (_req: unknown, res: express.Response) => res.status(401).json({ success: false }),
  };
});
vi.mock('../../../src/features/curriculum/services/PublicCurriculumService', () => ({
  publicCurriculumService: { getCurriculum: vi.fn(async () => ({ tracks: [] })) },
}));
vi.mock('../../../src/features/curriculum/services/CurriculumService', () => ({ curriculumService: {} }));

import { curriculumRoutes } from '../../../src/features/curriculum/routes/curriculum.routes';

const app = express();
app.use('/curriculum', curriculumRoutes);
app.use(errorMiddleware);

describe('GET /curriculum/public', () => {
  it('is reachable without a session', async () => {
    const res = await request(app).get('/curriculum/public');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ tracks: [] });
  });

  it('keeps other curriculum routes behind authentication', async () => {
    const res = await request(app).get('/curriculum/courses');
    expect(res.status).toBe(401);
  });
});
