import { ERROR_CODES, NotFoundError } from '../../../shared/errors';
import {
  RESOURCE_URL_TTL_SECONDS,
  contentResourceService,
  type ContentResourceService,
} from '../../content/services/content-resource.service';
import type { EntitlementService } from './EntitlementService';
import { entitlementService } from './EntitlementService';
import type { LabsRepository } from '../repositories/labs.repository';
import { labsRepository } from '../repositories/labs.repository';

export interface SlidesResult {
  labId: number;
  url: string;
  expiresAt: string;
  /** Title of the deck that was picked (lab, module or course deck). */
  title: string;
  source: 'lab' | 'module' | 'course';
}

export interface SlidesServiceDeps {
  repo: Pick<LabsRepository, 'findLabById'>;
  entitlement: Pick<EntitlementService, 'assertLabAccess'>;
  resources: Pick<ContentResourceService, 'resolveLabResources' | 'presignFile'>;
}

function defaultDeps(): SlidesServiceDeps {
  return {
    repo: labsRepository,
    entitlement: entitlementService,
    resources: contentResourceService,
  };
}

/**
 * Slides of a lab: the nearest deck attached to the lab, its module or its course
 * (lab > module > course, resolved from `content_resources`). The object key comes
 * only from the database; the client never supplies one. Returns a short-lived
 * presigned R2 GET URL.
 */
export class SlidesService {
  constructor(private readonly deps: SlidesServiceDeps = defaultDeps()) {}

  async getSlides(userId: number, labId: number): Promise<SlidesResult> {
    const lab = await this.deps.repo.findLabById(labId);
    if (!lab || !lab.isActive) {
      throw new NotFoundError('Lab not found.', [{ code: ERROR_CODES.LAB_NOT_FOUND }]);
    }
    await this.deps.entitlement.assertLabAccess(userId, labId);

    const { deck } = await this.deps.resources.resolveLabResources(labId);
    const url = deck ? await this.deps.resources.presignFile(deck.fileId, 'application/pdf') : null;
    if (!deck || !url) {
      throw new NotFoundError('No slides are available for this lab yet.', [
        { code: ERROR_CODES.SLIDES_NOT_FOUND },
      ]);
    }

    const expiresAt = new Date(Date.now() + RESOURCE_URL_TTL_SECONDS * 1000).toISOString();
    return { labId, url, expiresAt, title: deck.title, source: deck.source };
  }
}

export const slidesService = new SlidesService();
