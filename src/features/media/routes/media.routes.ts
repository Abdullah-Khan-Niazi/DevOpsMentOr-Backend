import { Router } from 'express';
import { PERMISSIONS } from '../../../shared/constants';
import { authenticate, authorizePermissions, validateRequest } from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { mediaController } from '../controllers/media.controller';
import {
  mediaDeleteQuerySchema,
  mediaFileIdParamSchema,
  mediaFolderQuerySchema,
  mediaListQuerySchema,
  mediaRenameBodySchema,
  mediaSyncBodySchema,
  mediaUploadCompleteBodySchema,
  mediaUploadInitBodySchema,
} from '../validators/media.validator';

/**
 * Admin media manager (`/admin/media/*`). Reads require `platform.curriculum.read`,
 * writes require `platform.curriculum.manage`. Literal segments are registered
 * before `/:fileId` routes.
 */
export const adminMediaRouter = Router();

adminMediaRouter.use(authenticate);

const read = authorizePermissions(PERMISSIONS.PLATFORM_CURRICULUM_READ);
const manage = authorizePermissions(PERMISSIONS.PLATFORM_CURRICULUM_MANAGE);

adminMediaRouter.get(
  '/media',
  read,
  validateRequest(mediaListQuerySchema, 'query'),
  asyncHandler((req, res) => mediaController.list(req, res)),
);

adminMediaRouter.get(
  '/media/folders',
  read,
  validateRequest(mediaFolderQuerySchema, 'query'),
  asyncHandler((req, res) => mediaController.folders(req, res)),
);

adminMediaRouter.post(
  '/media/sync',
  manage,
  validateRequest(mediaSyncBodySchema, 'body'),
  asyncHandler((req, res) => mediaController.sync(req, res)),
);

adminMediaRouter.post(
  '/media/uploads',
  manage,
  validateRequest(mediaUploadInitBodySchema, 'body'),
  asyncHandler((req, res) => mediaController.initUpload(req, res)),
);

adminMediaRouter.post(
  '/media/uploads/complete',
  manage,
  validateRequest(mediaUploadCompleteBodySchema, 'body'),
  asyncHandler((req, res) => mediaController.completeUpload(req, res)),
);

adminMediaRouter.get(
  '/media/:fileId/usage',
  read,
  validateRequest(mediaFileIdParamSchema, 'params'),
  asyncHandler((req, res) => mediaController.usage(req, res)),
);

adminMediaRouter.get(
  '/media/:fileId/url',
  read,
  validateRequest(mediaFileIdParamSchema, 'params'),
  asyncHandler((req, res) => mediaController.previewUrl(req, res)),
);

adminMediaRouter.patch(
  '/media/:fileId',
  manage,
  validateRequest(mediaFileIdParamSchema, 'params'),
  validateRequest(mediaRenameBodySchema, 'body'),
  asyncHandler((req, res) => mediaController.rename(req, res)),
);

adminMediaRouter.delete(
  '/media/:fileId',
  manage,
  validateRequest(mediaFileIdParamSchema, 'params'),
  validateRequest(mediaDeleteQuerySchema, 'query'),
  asyncHandler((req, res) => mediaController.remove(req, res)),
);
