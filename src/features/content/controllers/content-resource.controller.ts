import type { Request, Response } from 'express';
import { HTTP_STATUS } from '../../../shared/constants';
import { sendSuccess } from '../../../shared/utils';
import type { ContentOwnerTypeDto } from '../dto/content.dto';
import { contentResourceService, type ContentResourceService } from '../services/content-resource.service';

/** Route segment (plural) to owner type. */
const OWNER_TYPES: Record<string, ContentOwnerTypeDto> = {
  courses: 'course',
  modules: 'module',
  labs: 'lab',
};

function ownerOf(req: Request): { ownerType: ContentOwnerTypeDto; ownerId: number } {
  return {
    ownerType: OWNER_TYPES[String(req.params.ownerType)] ?? 'course',
    ownerId: Number(req.params.ownerId),
  };
}

/** Admin attachments of decks, videos and attachments to courses, modules and labs. */
export class ContentResourceController {
  constructor(private readonly service: ContentResourceService = contentResourceService) {}

  async list(req: Request, res: Response): Promise<Response> {
    const { ownerType, ownerId } = ownerOf(req);
    const resources = await this.service.listForOwner(ownerType, ownerId);
    return sendSuccess(res, resources, 'Resources retrieved successfully.');
  }

  async attach(req: Request, res: Response): Promise<Response> {
    const { ownerType, ownerId } = ownerOf(req);
    const resource = await this.service.attach(ownerType, ownerId, req.body);
    return sendSuccess(res, resource, 'Resource attached.', HTTP_STATUS.CREATED);
  }

  async update(req: Request, res: Response): Promise<Response> {
    const resource = await this.service.update(Number(req.params.resourceId), req.body);
    return sendSuccess(res, resource, 'Resource updated.');
  }

  async remove(req: Request, res: Response): Promise<Response> {
    await this.service.remove(Number(req.params.resourceId));
    return sendSuccess(res, null, 'Resource removed.');
  }
}

export const contentResourceController = new ContentResourceController();
