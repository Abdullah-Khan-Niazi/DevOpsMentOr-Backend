import { Router } from 'express';
import { contentResourceRoutes } from './routes/content-resource.routes';
import { labImageRoutes } from './routes/lab-image.routes';

/** Admin content routes (resources and lab images); mounted once under `/admin`. */
export const adminContentRoutes = Router();
adminContentRoutes.use(contentResourceRoutes);
adminContentRoutes.use(labImageRoutes);

export { contentResourceService, deleteResourcesForOwner, RESOURCE_URL_TTL_SECONDS } from './services/content-resource.service';
export type { LabResourcesDto, LabDeckDto, CourseLearnerResourcesDto } from './dto/content.dto';
export { labImageService } from './services/lab-image.service';
