import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LabImageService,
  type EngineLabImage,
  type LabImageServiceDeps,
} from '../../../src/features/content/services/lab-image.service';
import type { LabImageRepository, LabImageRow } from '../../../src/features/content/repositories/lab-image.repository';

type Fn = ReturnType<typeof vi.fn>;

function imageRow(overrides: Partial<LabImageRow> = {}): LabImageRow {
  return {
    imageId: 1,
    name: 'base',
    reference: 'devopsmentor/tc-base:1',
    toolchain: 'base',
    description: 'Base image',
    shellUser: 'root',
    exposedPorts: null,
    requiresSysbox: false,
    defaultCpu: 1,
    defaultRamMb: 1024,
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function engineImage(overrides: Partial<EngineLabImage> = {}): EngineLabImage {
  return {
    name: 'docker',
    reference: 'devopsmentor/tc-docker:1',
    toolchain: 'docker',
    shellUser: 'root',
    exposedPorts: [{ port: 8080, label: 'App' }],
    requiresSysbox: true,
    description: 'Docker lab',
    sizeBytes: 123,
    ...overrides,
  };
}

function makeService(options: {
  engine?: EngineLabImage[];
  rows?: LabImageRow[];
  repo?: Record<string, Fn>;
} = {}) {
  const rows = options.rows ?? [imageRow()];
  const repo: Record<string, Fn> = {
    listAll: vi.fn(async () => rows),
    findById: vi.fn(async (id: number) => rows.find((row) => row.imageId === id) ?? null),
    findByReference: vi.fn(async (reference: string) => rows.find((row) => row.reference === reference) ?? null),
    findByName: vi.fn(async (name: string) => rows.find((row) => row.name === name) ?? null),
    insert: vi.fn(async () => 42),
    update: vi.fn(async () => undefined),
    deactivateMissing: vi.fn(async () => undefined),
    ...options.repo,
  };
  const engine = { listImages: vi.fn(async () => options.engine ?? []) };
  const service = new LabImageService({ repo, engine } as unknown as LabImageServiceDeps);
  return { service, repo, engine };
}

describe('LabImageService.sync (engine images to lab_images)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts unknown images, updates known ones by reference and deactivates the missing ones', async () => {
    const rows = [
      imageRow({ imageId: 1, name: 'base', reference: 'devopsmentor/tc-base:1' }),
      imageRow({ imageId: 2, name: 'old', reference: 'devopsmentor/tc-old:1', isActive: true }),
    ];
    const { service, repo } = makeService({
      rows,
      engine: [
        engineImage({ name: 'base', reference: 'devopsmentor/tc-base:1', toolchain: 'base', description: '' }),
        engineImage({ name: 'docker', reference: 'devopsmentor/tc-docker:1' }),
      ],
    });

    const result = await service.sync();

    expect(repo.update).toHaveBeenCalledWith(1, expect.objectContaining({ toolchain: 'base', description: null, isActive: true }));
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      name: 'docker',
      reference: 'devopsmentor/tc-docker:1',
      toolchain: 'docker',
      requiresSysbox: true,
      // docker is a terminal-only toolchain: the image label's 8080 is a dead port and is dropped
      exposedPorts: [],
      isActive: true,
    }));
    expect(repo.deactivateMissing).toHaveBeenCalledWith(['devopsmentor/tc-base:1', 'devopsmentor/tc-docker:1']);
    expect(result).toMatchObject({ total: 2, created: 1, updated: 1, deactivated: 1 });
  });

  it('reuses the row with the same name when an image is rebuilt under a new reference', async () => {
    const rows = [imageRow({ imageId: 3, name: 'base', reference: 'devopsmentor/tc-base:1' })];
    const { service, repo } = makeService({
      rows,
      engine: [engineImage({ name: 'base', reference: 'devopsmentor/tc-base:2', toolchain: 'base' })],
    });

    const result = await service.sync();

    expect(repo.insert).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledWith(3, expect.objectContaining({ reference: 'devopsmentor/tc-base:2' }));
    expect(result).toMatchObject({ created: 0, updated: 1, deactivated: 0 });
  });

  it('deactivates every active image when the engine reports none', async () => {
    const { service, repo } = makeService({ rows: [imageRow()], engine: [] });

    const result = await service.sync();

    expect(repo.deactivateMissing).toHaveBeenCalledWith([]);
    expect(result).toMatchObject({ total: 0, deactivated: 1 });
  });
});

describe('LabImageService.update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('patches the editable fields and returns the image', async () => {
    const rows = [imageRow({ imageId: 1 })];
    const { service, repo } = makeService({ rows });

    const dto = await service.update(1, { defaultCpu: 2, defaultRamMb: 2048, isActive: false });

    expect(repo.update).toHaveBeenCalledWith(1, { defaultCpu: 2, defaultRamMb: 2048, isActive: false });
    expect(dto).toMatchObject({ imageId: 1, name: 'base' });
  });

  it('404 LAB_IMAGE_NOT_FOUND for an unknown image', async () => {
    const { service } = makeService({ rows: [] });

    await expect(service.update(9, { isActive: true })).rejects.toMatchObject({
      statusCode: 404,
      errors: [{ code: 'LAB_IMAGE_NOT_FOUND' }],
    });
  });

  it('409 LAB_IMAGE_NAME_TAKEN when another image already has the name', async () => {
    const rows = [imageRow({ imageId: 1, name: 'base' }), imageRow({ imageId: 2, name: 'python', reference: 'devopsmentor/tc-python:1' })];
    const { service, repo } = makeService({ rows });

    await expect(service.update(1, { name: 'python' })).rejects.toMatchObject({
      statusCode: 409,
      errors: [{ code: 'LAB_IMAGE_NAME_TAKEN' }],
    });
    expect(repo.update).not.toHaveBeenCalled();
  });
});
