import type { Request, Response } from 'express';
import { HTTP_STATUS } from '../../../shared/constants/http-status';
import { sendSuccess } from '../../../shared/utils';
import type { MediaActor, MediaUploadCompleteInput } from '../dto/media.dto';
import { mediaService } from '../services/media.service';
import type {
  MediaDeleteQueryDto,
  MediaFolderQueryDto,
  MediaListQueryDto,
  MediaRenameBodyDto,
  MediaUploadInitBodyDto,
} from '../validators/media.validator';

function actorFrom(req: Request): MediaActor {
  return { userId: Number(req.user?.sub) };
}

function fileIdFrom(req: Request): number {
  return Number(req.params.fileId);
}

/** Admin media manager HTTP handlers (contract 6.1). */
export class MediaController {
  async list(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.list(req.query as unknown as MediaListQueryDto);
    return sendSuccess(res, data, 'Media retrieved successfully.');
  }

  async folders(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.folders(req.query as unknown as MediaFolderQueryDto);
    return sendSuccess(res, data, 'Media folders retrieved successfully.');
  }

  async sync(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.sync(actorFrom(req), req.body as { prefix: string });
    return sendSuccess(res, data, 'Media synced successfully.');
  }

  async initUpload(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.initUpload(req.body as MediaUploadInitBodyDto);
    return sendSuccess(res, data, 'Upload initialised.', HTTP_STATUS.CREATED);
  }

  async completeUpload(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.completeUpload(
      actorFrom(req),
      req.body as MediaUploadCompleteInput,
    );
    return sendSuccess(res, data, 'Upload completed successfully.');
  }

  async rename(req: Request, res: Response): Promise<Response> {
    const body = req.body as MediaRenameBodyDto;
    const data = await mediaService.rename(fileIdFrom(req), body.key);
    return sendSuccess(res, data, 'File renamed successfully.');
  }

  async remove(req: Request, res: Response): Promise<Response> {
    const query = req.query as unknown as MediaDeleteQueryDto;
    const data = await mediaService.delete(fileIdFrom(req), query.force);
    return sendSuccess(res, data, 'File deleted successfully.');
  }

  async usage(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.usage(fileIdFrom(req));
    return sendSuccess(res, data, 'File usage retrieved successfully.');
  }

  async previewUrl(req: Request, res: Response): Promise<Response> {
    const data = await mediaService.previewUrl(fileIdFrom(req));
    return sendSuccess(res, data, 'Preview URL generated successfully.');
  }
}

export const mediaController = new MediaController();
