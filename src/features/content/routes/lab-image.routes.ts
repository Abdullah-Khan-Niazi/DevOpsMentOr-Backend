import { Router } from 'express';
import { PERMISSIONS } from '../../../shared/constants';
import { authenticate, authorizePermissions, validateRequest } from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { labImageController } from '../controllers/lab-image.controller';
import { labImageIdParamSchema, updateLabImageSchema } from '../validators/lab-image.validator';

/**
 * Lab image routes, mounted under `/admin`. Reads need `platform.curriculum.read`,
 * writes (sync and edit) need `platform.curriculum.manage`.
 */
const labImageRoutes = Router();

labImageRoutes.use(authenticate);

const read = authorizePermissions(PERMISSIONS.PLATFORM_CURRICULUM_READ);
const manage = authorizePermissions(PERMISSIONS.PLATFORM_CURRICULUM_MANAGE);

labImageRoutes.get(
  '/lab-images',
  read,
  asyncHandler((req, res) => labImageController.list(req, res)),
);

labImageRoutes.post(
  '/lab-images/sync',
  manage,
  asyncHandler((req, res) => labImageController.sync(req, res)),
);

labImageRoutes.patch(
  '/lab-images/:imageId',
  manage,
  validateRequest(labImageIdParamSchema, 'params'),
  validateRequest(updateLabImageSchema, 'body'),
  asyncHandler((req, res) => labImageController.update(req, res)),
);

export { labImageRoutes };
