import { Router } from 'express';
import { PERMISSIONS } from '../../../shared/constants';
import { authenticate, authorizePermissions, validateRequest } from '../../../shared/middleware';
import { asyncHandler } from '../../../shared/utils';
import { contentResourceController } from '../controllers/content-resource.controller';
import {
  attachResourceSchema,
  resourceIdParamSchema,
  resourceOwnerParamSchema,
  updateResourceSchema,
} from '../validators/content-resource.validator';

/**
 * Content resource routes, mounted under `/admin`. Reads need `platform.curriculum.read`,
 * writes need `platform.curriculum.manage`.
 */
const contentResourceRoutes = Router();

contentResourceRoutes.use(authenticate);

const read = authorizePermissions(PERMISSIONS.PLATFORM_CURRICULUM_READ);
const manage = authorizePermissions(PERMISSIONS.PLATFORM_CURRICULUM_MANAGE);

contentResourceRoutes.get(
  '/curriculum/:ownerType/:ownerId/resources',
  read,
  validateRequest(resourceOwnerParamSchema, 'params'),
  asyncHandler((req, res) => contentResourceController.list(req, res)),
);

contentResourceRoutes.post(
  '/curriculum/:ownerType/:ownerId/resources',
  manage,
  validateRequest(resourceOwnerParamSchema, 'params'),
  validateRequest(attachResourceSchema, 'body'),
  asyncHandler((req, res) => contentResourceController.attach(req, res)),
);

contentResourceRoutes.patch(
  '/curriculum/resources/:resourceId',
  manage,
  validateRequest(resourceIdParamSchema, 'params'),
  validateRequest(updateResourceSchema, 'body'),
  asyncHandler((req, res) => contentResourceController.update(req, res)),
);

contentResourceRoutes.delete(
  '/curriculum/resources/:resourceId',
  manage,
  validateRequest(resourceIdParamSchema, 'params'),
  asyncHandler((req, res) => contentResourceController.remove(req, res)),
);

export { contentResourceRoutes };
