import type { Request, Response } from 'express';
import { sendSuccess } from '../../../shared/utils';
import { publicCurriculumService } from '../services/PublicCurriculumService';

export class PublicCurriculumController {
  async getPublic(_req: Request, res: Response): Promise<Response> {
    const data = await publicCurriculumService.getCurriculum();
    res.set('Cache-Control', 'public, max-age=60');
    return sendSuccess(res, data, 'Curriculum retrieved successfully.');
  }
}

export const publicCurriculumController = new PublicCurriculumController();
