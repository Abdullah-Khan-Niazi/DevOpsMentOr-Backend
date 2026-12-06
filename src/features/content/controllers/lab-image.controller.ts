import type { Request, Response } from 'express';
import { sendSuccess } from '../../../shared/utils';
import { labImageService, type LabImageService } from '../services/lab-image.service';

/** Admin registry of toolchain images (`lab_images`). */
export class LabImageController {
  constructor(private readonly service: LabImageService = labImageService) {}

  async list(_req: Request, res: Response): Promise<Response> {
    const images = await this.service.list();
    return sendSuccess(res, images, 'Lab images retrieved successfully.');
  }

  async sync(_req: Request, res: Response): Promise<Response> {
    const result = await this.service.sync();
    return sendSuccess(res, result, 'Lab images synced.');
  }

  async update(req: Request, res: Response): Promise<Response> {
    const image = await this.service.update(Number(req.params.imageId), req.body);
    return sendSuccess(res, image, 'Lab image updated.');
  }
}

export const labImageController = new LabImageController();
