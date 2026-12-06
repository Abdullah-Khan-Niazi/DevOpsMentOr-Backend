import { eq } from 'drizzle-orm';
import { db } from '../../../app/database';
import { labs } from '../../../app/database/schema';
import { ERROR_CODES, NotFoundError } from '../../../shared/errors';
import type { EntitlementService } from './EntitlementService';
import { entitlementService } from './EntitlementService';
import type { LabsRepository } from '../repositories/labs.repository';
import { labsRepository } from '../repositories/labs.repository';

export interface WalkthroughResult {
  labId: number;
  markdown: string;
}

export interface WalkthroughServiceDeps {
  repo: Pick<LabsRepository, 'findLabById'>;
  entitlement: Pick<EntitlementService, 'assertLabAccess'>;
  /** Stored walkthrough markdown of a lab (`labs.walkthrough_md`), or null. */
  findWalkthroughMd: (labId: number) => Promise<string | null>;
}

async function findWalkthroughMd(labId: number): Promise<string | null> {
  const rows = await db
    .select({ walkthroughMd: labs.walkthroughMd })
    .from(labs)
    .where(eq(labs.labId, labId))
    .limit(1);
  return rows[0]?.walkthroughMd ?? null;
}

function defaultDeps(): WalkthroughServiceDeps {
  return { repo: labsRepository, entitlement: entitlementService, findWalkthroughMd };
}

/**
 * Lab walkthrough: the markdown stored on the lab (`labs.walkthrough_md`). Learners
 * must have an active lab that passes the entitlement check. No Labs engine call.
 */
export class WalkthroughService {
  constructor(private readonly deps: WalkthroughServiceDeps = defaultDeps()) {}

  async getWalkthrough(userId: number, labId: number): Promise<WalkthroughResult> {
    const lab = await this.deps.repo.findLabById(labId);
    if (!lab || !lab.isActive) {
      throw new NotFoundError('Lab not found.', [{ code: ERROR_CODES.LAB_NOT_FOUND }]);
    }
    await this.deps.entitlement.assertLabAccess(userId, labId);

    const markdown = await this.deps.findWalkthroughMd(labId);
    if (markdown === null || markdown.trim().length === 0) {
      throw new NotFoundError('No walkthrough is available for this lab yet.', [
        { code: ERROR_CODES.WALKTHROUGH_NOT_FOUND },
      ]);
    }
    return { labId, markdown };
  }
}

export const walkthroughService = new WalkthroughService();
