import { ConflictError, ERROR_CODES, NotFoundError } from '../../../shared/errors';
import { containerOrchestrationAdapter } from '../../labs/adapters/container-orchestration.adapter';
import { effectiveWebPorts } from './lab-image-ports';
import type { LabImageDto, LabImageSyncResultDto } from '../dto/content.dto';
import { labImageRepository, type LabImageRepository, type LabImageRow } from '../repositories/lab-image.repository';

/** One image as the Labs engine reports it (`GET /images`). */
export interface EngineLabImage {
  name: string;
  reference: string;
  toolchain: string;
  shellUser: 'student' | 'root';
  exposedPorts: Array<{ port: number; label: string }>;
  requiresSysbox: boolean;
  description: string;
  sizeBytes: number;
}

export interface UpdateLabImageInput {
  name?: string;
  description?: string | null;
  defaultCpu?: number;
  defaultRamMb?: number;
  isActive?: boolean;
}

export interface LabImageServiceDeps {
  repo: LabImageRepository;
  engine: { listImages: () => Promise<EngineLabImage[]> };
}

function defaultDeps(): LabImageServiceDeps {
  return { repo: labImageRepository, engine: containerOrchestrationAdapter };
}

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

function nameTaken(): ConflictError {
  return new ConflictError('Another lab image already uses this name.', [{ code: ERROR_CODES.LAB_IMAGE_NAME_TAKEN }]);
}

function imageNotFound(): NotFoundError {
  return new NotFoundError('Lab image not found.', [{ code: ERROR_CODES.LAB_IMAGE_NOT_FOUND }]);
}

export function toLabImageDto(row: LabImageRow): LabImageDto {
  return {
    imageId: row.imageId,
    name: row.name,
    reference: row.reference,
    toolchain: row.toolchain,
    description: row.description,
    shellUser: row.shellUser,
    exposedPorts: effectiveWebPorts(row.toolchain, row.exposedPorts),
    requiresSysbox: row.requiresSysbox,
    defaultCpu: row.defaultCpu,
    defaultRamMb: row.defaultRamMb,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Toolchain image registry (`lab_images`). Rows are the only images an admin can pick
 * for a lab. The sync upserts rows from the Labs engine by reference and deactivates
 * the rows the engine no longer reports; admin edits never touch the engine-owned fields.
 */
export class LabImageService {
  constructor(private readonly deps: LabImageServiceDeps = defaultDeps()) {}

  async list(): Promise<LabImageDto[]> {
    const rows = await this.deps.repo.listAll();
    return rows.map(toLabImageDto);
  }

  /** Pulls the engine's image list and reconciles `lab_images` with it. */
  async sync(): Promise<LabImageSyncResultDto> {
    const engineImages = await this.deps.engine.listImages();
    const references = new Set(engineImages.map((image) => image.reference));
    const before = await this.deps.repo.listAll();
    const touched = new Set<number>();

    let created = 0;
    let updated = 0;
    for (const image of engineImages) {
      const fields = {
        toolchain: image.toolchain,
        description: image.description.length > 0 ? image.description : null,
        shellUser: image.shellUser,
        exposedPorts: effectiveWebPorts(image.toolchain, image.exposedPorts),
        requiresSysbox: image.requiresSysbox,
        isActive: true,
      };
      const byReference = await this.deps.repo.findByReference(image.reference);
      if (byReference) {
        touched.add(byReference.imageId);
        await this.deps.repo.update(byReference.imageId, fields);
        updated += 1;
        continue;
      }
      // A rebuilt image under a new reference keeps its row (and its name) when the name matches.
      const byName = await this.deps.repo.findByName(image.name);
      if (byName) {
        touched.add(byName.imageId);
        await this.deps.repo.update(byName.imageId, { ...fields, reference: image.reference });
        updated += 1;
        continue;
      }
      await this.deps.repo.insert({ name: image.name, reference: image.reference, ...fields });
      created += 1;
    }

    const deactivated = before.filter(
      (row) => row.isActive && !references.has(row.reference) && !touched.has(row.imageId),
    ).length;
    await this.deps.repo.deactivateMissing([...references]);
    return {
      total: engineImages.length,
      created,
      updated,
      deactivated,
      images: await this.list(),
    };
  }

  /** Admin edit of the editable fields (`PATCH /admin/lab-images/:imageId`). */
  async update(imageId: number, input: UpdateLabImageInput): Promise<LabImageDto> {
    const existing = await this.deps.repo.findById(imageId);
    if (!existing) {
      throw imageNotFound();
    }
    const fields: Partial<LabImageRow> = {};
    if (input.name !== undefined && input.name !== existing.name) {
      const holder = await this.deps.repo.findByName(input.name);
      if (holder && holder.imageId !== imageId) {
        throw nameTaken();
      }
      fields.name = input.name;
    }
    if (input.description !== undefined) fields.description = input.description;
    if (input.defaultCpu !== undefined) fields.defaultCpu = input.defaultCpu;
    if (input.defaultRamMb !== undefined) fields.defaultRamMb = input.defaultRamMb;
    if (input.isActive !== undefined) fields.isActive = input.isActive;

    if (Object.keys(fields).length > 0) {
      try {
        await this.deps.repo.update(imageId, fields);
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw nameTaken();
        }
        throw error;
      }
    }
    const row = await this.deps.repo.findById(imageId);
    if (!row) {
      throw imageNotFound();
    }
    return toLabImageDto(row);
  }
}

export const labImageService = new LabImageService();
