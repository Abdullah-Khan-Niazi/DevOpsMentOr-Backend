import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminLabService, type AdminLabServiceDeps } from '../../../src/features/labs/services/AdminLabService';
import { auditLogService } from '../../../src/features/admin/services/audit-log.service';

interface Fake {
  labOwner: unknown[];
  trackRows: Array<Record<string, unknown>>;
  trackExisting: unknown[];
  trackContentRows: Array<{ contentId: number }>;
  courseRows: unknown[];
  proLabQueue: unknown[][];
  proLabDefault: unknown[];
  passers: number;
  writes: Array<{ op: string; table: string; values?: unknown }>;
  executes: number;
  transactions: number;
  txError: unknown;
  nextId: number;
}

const fake = vi.hoisted(() => ({ s: {} as Fake }));

vi.mock('../../../src/features/content', () => ({
  contentResourceService: {},
  deleteResourcesForOwner: vi.fn(async () => undefined),
}));

vi.mock('../../../src/features/admin/services/audit-log.service', () => ({
  auditLogService: { record: vi.fn(async () => undefined) },
}));

vi.mock('../../../src/app/database', async () => {
  const { getTableName } = await import('drizzle-orm');
  const nameOf = (table: unknown): string => getTableName(table as never);

  const resolve = (table: string, keys: string[]): unknown[] => {
    const s = fake.s;
    switch (table) {
      case 'labs':
        return keys.includes('total') ? [{ total: 0 }] : s.labOwner;
      case 'tracks':
        return keys.length === 0 ? s.trackRows : s.trackExisting;
      case 'track_content':
        if (keys.includes('value')) return [{ value: s.trackContentRows.length }];
        if (keys.includes('total')) return [{ trackId: 5, total: s.trackContentRows.length }];
        if (keys.includes('title')) return s.trackContentRows.map((r, i) => ({ courseId: r.contentId, title: `Course ${r.contentId}`, isPublished: true, displayOrder: i + 1, required: true }));
        return s.trackContentRows;
      case 'academy_courses':
        return s.courseRows;
      case 'pro_labs':
        return s.proLabQueue.length > 0 ? (s.proLabQueue.shift() as unknown[]) : s.proLabDefault;
      case 'activity_logs':
        return [{ total: s.passers }];
      default:
        return [];
    }
  };

  const select = (fields?: Record<string, unknown>) => {
    let table = '';
    const keys = fields ? Object.keys(fields) : [];
    const b = {
      from(t: unknown) { table = nameOf(t); return b; },
      innerJoin() { return b; }, where() { return b; }, orderBy() { return b; }, limit() { return b; }, groupBy() { return b; },
      then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) { return Promise.resolve(resolve(table, keys)).then(res, rej); },
    };
    return b;
  };
  const write = (op: string, target: unknown) => {
    let values: unknown;
    const b = {
      values(v: unknown) { values = v; return b; }, set(v: unknown) { values = v; return b; }, where() { return b; },
      onDuplicateKeyUpdate() { return b; },
      then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) {
        fake.s.writes.push({ op, table: nameOf(target), values });
        return Promise.resolve(op === 'insert' ? [{ insertId: fake.s.nextId++ }] : undefined).then(res, rej);
      },
    };
    return b;
  };
  const db: Record<string, unknown> = {
    select,
    insert: (t: unknown) => write('insert', t),
    update: (t: unknown) => write('update', t),
    delete: (t: unknown) => write('delete', t),
    execute: vi.fn(async () => { fake.s.executes += 1; }),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      fake.s.transactions += 1;
      if (fake.s.txError) throw fake.s.txError;
      return fn(db);
    }),
  };
  return { db };
});

const actor = { userId: 3, ipAddress: '127.0.0.1', userAgent: 'vitest' };

const validSpec = (ids: string[] = ['s1'], stepOverrides: Record<string, Record<string, unknown>> = {}) => ({
  version: 3, mode: 'guided', scenario: { intro: 'Intro', setup: [], verifyBrokenFirst: false }, completionBonus: 50,
  tasks: [{
    id: 't1', title: 'Task one', instructions: '',
    steps: ids.map((id) => ({
      id, title: `Step ${id}`, instructions: 'Do it', kind: 'task', setup: [],
      check: { type: 'command', command: `check-${id}`, expect: { mode: 'exitCode', value: 0 } },
      hints: [], points: 25, hintCost: 5, wrongPenalty: 0, guessPenalty: 0, ...(stepOverrides[id] ?? {}),
    })),
  }],
});

const labRow = (overrides: Record<string, unknown> = {}) => ({
  labId: 1, labName: 'Linux Basics', slug: 'c01-m01-linux', description: null, difficultyId: 1, difficultyName: 'Easy',
  categoryId: null, categoryName: null, labType: 'pro_lab', isActive: false, isPremium: false, estimatedHours: 1,
  networkDiagramUrl: null, imageId: 5, imageName: 'base', imageIsActive: true, cpuCores: null, ramMb: null,
  hasWalkthrough: false, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), ...overrides,
});

const trackRow = (overrides: Record<string, unknown> = {}) => ({
  trackId: 5, trackName: 'DevOps', slug: 'devops', description: null, difficultyId: 1, categoryId: null,
  isActive: true, isPremium: false, totalLabs: 0, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), ...overrides,
});

function make(deps: Partial<Record<keyof AdminLabServiceDeps, unknown>> = {}) {
  const repo = {
    listLabs: vi.fn(async () => [labRow()]),
    findLabById: vi.fn(async () => labRow()),
    countLabUsage: vi.fn(async () => ({ itemIds: [], activeInstances: 0, completions: 0, learnersWithProgress: 0 })),
    setLabActive: vi.fn(async () => undefined),
    listAllInstances: vi.fn(async () => ({ rows: [], total: 0 })),
    findInstanceById: vi.fn(async () => ({ instanceId: 8, userId: 99, labId: 1, status: 'running' })),
    findInstanceForUser: vi.fn(async () => ({ instanceId: 8, userId: 3, labId: 1, status: 'running' })),
    findAnyActiveInstanceForUser: vi.fn(async () => null),
    findImageById: vi.fn(async () => ({ imageId: 5, name: 'base', isActive: true })),
    findWalkthroughMd: vi.fn(async () => null),
    getPointsMultiplier: vi.fn(async () => 1.5),
    updateInstanceStatus: vi.fn(async () => undefined),
    ...(deps.repo as object | undefined),
  };
  const orchestration = {
    terminateInstance: vi.fn(async () => undefined),
    ...(deps.orchestration as object | undefined),
  };
  const checks = {
    evaluate: vi.fn(async () => ({ passed: true, reason: 'passed', exitCode: 0, statusCode: null, durationMs: 5, stdout: 'out', stderr: '' })),
    runSetup: vi.fn(async () => undefined),
    ...(deps.checks as object | undefined),
  };
  const labs = {
    provisionInstance: vi.fn(async () => ({ instanceId: 50, terminalWsUrl: 'https://p/i/t/terminal/', services: [] })),
    terminateInstance: vi.fn(async () => ({ instanceId: 8, status: 'terminated' })),
    describeRuntime: vi.fn(async () => ({ terminalWsUrl: 'https://p/i/old/terminal/', services: [], status: 'running' })),
    ...(deps.labs as object | undefined),
  };
  const service = new AdminLabService({ repo, orchestration, checks, labs } as unknown as AdminLabServiceDeps);
  return { service, repo, orchestration, checks, labs };
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.s = {
    labOwner: [], trackRows: [trackRow()], trackExisting: [], trackContentRows: [], courseRows: [{ courseId: 4 }],
    proLabQueue: [], proLabDefault: [{ storedSpec: validSpec() }], passers: 0, writes: [], executes: 0, transactions: 0,
    txError: null, nextId: 77,
  };
});

describe('AdminLabService labs', () => {
  it('creates a lab and its pro_labs row in ONE transaction, inactive, with required_root_count owned by the spec', async () => {
    const { service } = make();
    const created = await service.createLab(actor, {
      labName: 'Linux Basics', slug: 'c01-m01-linux', difficultyId: 1, labType: 'pro_lab', isPremium: false, estimatedHours: 1,
      imageId: 5, cpuCores: 2, ramMb: 1024, spec: validSpec(['s1', 's2']),
    } as never);
    expect(fake.s.transactions).toBe(1);
    const insert = fake.s.writes.find((w) => w.op === 'insert' && w.table === 'labs');
    expect(insert?.values).toMatchObject({ slug: 'c01-m01-linux', isActive: false, imageId: 5, cpuCores: 2, ramMb: 1024 });
    expect(fake.s.executes).toBe(1);
    expect(fake.s.writes.find((w) => w.table === 'labs')).toBeDefined();
    expect(created.labName).toBe('Linux Basics');
    expect(created.scoring.pointsMultiplier).toBe(1.5);
    expect(created.scoring.completionBonusScaled).toBe(created.scoring.completionBonusBase === null ? null : Math.round(created.scoring.completionBonusBase * 1.5));
    expect(auditLogService.record).toHaveBeenCalledWith(expect.objectContaining({ action: expect.any(String), targetType: 'lab' }));
  });

  it('generates a unique kebab slug from the name when none is sent', async () => {
    const { service } = make();
    await service.createLab(actor, { labName: 'Git Branching & Merging!', difficultyId: 1, labType: 'pro_lab', imageId: 5 } as never);
    const insert = fake.s.writes.find((w) => w.op === 'insert' && w.table === 'labs');
    expect(insert?.values).toMatchObject({ slug: 'git-branching-merging', isActive: false });
  });

  it('404s LAB_IMAGE_NOT_FOUND for an unknown image and writes nothing', async () => {
    const { service } = make({ repo: { findImageById: vi.fn(async () => null) } });
    await expect(service.createLab(actor, { labName: 'Linux', slug: 'linux', difficultyId: 1, labType: 'pro_lab', imageId: 99 } as never))
      .rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'LAB_IMAGE_NOT_FOUND' }] });
    expect(fake.s.writes).toHaveLength(0);
  });

  it('creates a sherlock lab with its sherlocks row and no spec, and refuses a spec on a sherlock', async () => {
    const { service } = make();
    await service.createLab(actor, {
      labName: 'Forensics', slug: 'forensics', difficultyId: 1, labType: 'sherlock', isPremium: false, estimatedHours: 0,
      sherlockConfig: { questions: [{ id: 'q1', text: 'Q' }], answers: [{ id: 'q1', answer: 'A' }], requiredCorrectAnswers: 1 },
    } as never);
    expect(fake.s.writes.some((w) => w.op === 'insert' && w.table === 'sherlocks')).toBe(true);
    expect(fake.s.executes).toBe(0);

    await expect(service.createLab(actor, {
      labName: 'Forensics 2', slug: 'forensics-2', difficultyId: 1, labType: 'sherlock', spec: validSpec(),
    } as never)).rejects.toMatchObject({ statusCode: 422 });
  });

  it('422s an invalid spec with LAB_SPEC_INVALID and issue paths, writing nothing', async () => {
    const { service } = make();
    const error = await service.createLab(actor, {
      labName: 'Bad', slug: 'bad-lab', difficultyId: 1, labType: 'pro_lab',
      spec: { version: 3, tasks: [] },
    } as never).catch((e: unknown) => e) as { statusCode: number; errors: Array<Record<string, unknown>> };
    expect(error.statusCode).toBe(422);
    expect(error.errors[0]).toMatchObject({ code: 'LAB_SPEC_INVALID' });
    expect(error.errors.length).toBeGreaterThan(1);
    expect(fake.s.writes).toHaveLength(0);
    expect(fake.s.transactions).toBe(0);
  });

  it('409s SLUG_TAKEN when slug or title exists, including a duplicate key at insert time', async () => {
    const { service } = make();
    fake.s.labOwner = [{ labId: 9 }];
    await expect(service.createLab(actor, { labName: 'X lab', slug: 'x-lab', difficultyId: 1, labType: 'vip_lab' } as never))
      .rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'SLUG_TAKEN' }] });

    fake.s.labOwner = [];
    fake.s.txError = Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
    await expect(service.createLab(actor, { labName: 'X lab', slug: 'x-lab', difficultyId: 1, labType: 'vip_lab' } as never))
      .rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'SLUG_TAKEN' }] });
  });

  describe('saveSpec', () => {
    it('saves a valid spec, upserting pro_labs, and audits', async () => {
      const { service } = make();
      const result = await service.saveSpec(actor, 1, validSpec(['s1', 's2']));
      expect(fake.s.executes).toBe(1);
      expect(result.warnings).toEqual(expect.any(Array));
      expect(auditLogService.record).toHaveBeenCalled();
    });

    it('returns liveInstances and 409s LAB_IN_USE without confirm when learners run the lab', async () => {
      const repo = { countLabUsage: vi.fn(async () => ({ itemIds: [], activeInstances: 2, completions: 0, learnersWithProgress: 0 })) };
      const { service } = make({ repo });
      await expect(service.saveSpec(actor, 1, validSpec())).rejects.toMatchObject({
        statusCode: 409,
        errors: [{ code: 'LAB_IN_USE', liveInstances: 2 }],
      });
      expect(fake.s.executes).toBe(0);
      const saved = await service.saveSpec(actor, 1, validSpec(), true);
      expect(saved.liveInstances).toBe(2);
      expect(fake.s.executes).toBe(1);
    });

    it('422s an invalid spec with LAB_SPEC_INVALID and does not write', async () => {
      const { service } = make();
      const error = await service.saveSpec(actor, 1, { version: 3 }).catch((e: unknown) => e) as { statusCode: number; errors: Array<Record<string, unknown>> };
    expect(error.statusCode).toBe(422);
    expect(error.errors[0]).toMatchObject({ code: 'LAB_SPEC_INVALID' });
      expect(fake.s.executes).toBe(0);
    });

    it('422s a sherlock lab and 404s an unknown lab', async () => {
      const sherlock = make({ repo: { findLabById: vi.fn(async () => labRow({ labType: 'sherlock' })) } });
      await expect(sherlock.service.saveSpec(actor, 1, validSpec())).rejects.toMatchObject({ statusCode: 422 });
      const missing = make({ repo: { findLabById: vi.fn(async () => null) } });
      await expect(missing.service.saveSpec(actor, 9, validSpec())).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'LAB_NOT_FOUND' }] });
    });

    it('warns when a removed step id was passed by learners', async () => {
      const { service } = make();
      fake.s.proLabQueue = [[{ storedSpec: validSpec(['s1', 's2']) }]];
      fake.s.passers = 3;
      const result = await service.saveSpec(actor, 1, validSpec(['s1']));
      expect(result.warnings).toContain('Step s2 was removed or renamed; 3 learners passed it');
    });

    it('does not warn for a removed step nobody passed', async () => {
      const { service } = make();
      fake.s.proLabQueue = [[{ storedSpec: validSpec(['s1', 's2']) }]];
      fake.s.passers = 0;
      const result = await service.saveSpec(actor, 1, validSpec(['s1']));
      expect(result.warnings.some((w) => w.includes('removed or renamed'))).toBe(false);
    });
  });

  it('validateSpec never throws: invalid input is reported as issues', () => {
    const { service } = make();
    const bad = service.validateSpec({ nope: true });
    expect(bad.valid).toBe(false);
    expect(bad.issues.length).toBeGreaterThan(0);
    const good = service.validateSpec(validSpec());
    expect(good.valid).toBe(true);
    expect(good.issues).toEqual([]);
  });

  describe('activation gates (isLabReady)', () => {
    it('409s LAB_NOT_READY when the stored spec is missing or not v3', async () => {
      const { service, repo } = make();
      fake.s.proLabDefault = [];
      await expect(service.setActive(actor, 1, true)).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'LAB_NOT_READY' }] });
      fake.s.proLabDefault = [{ storedSpec: { cp1: 'legacy' } }];
      await expect(service.setActive(actor, 1, true)).rejects.toMatchObject({ errors: [{ code: 'LAB_NOT_READY' }] });
      fake.s.proLabDefault = [{ storedSpec: { version: 2, steps: [] } }];
      await expect(service.setActive(actor, 1, true)).rejects.toMatchObject({ errors: [{ code: 'LAB_NOT_READY' }] });
      expect(repo.setLabActive).not.toHaveBeenCalled();
    });

    it('409s LAB_NOT_READY without an image or with an inactive image', async () => {
      for (const row of [labRow({ imageId: null, imageName: null, imageIsActive: null }), labRow({ imageIsActive: false })]) {
        const { service, repo } = make({ repo: { findLabById: vi.fn(async () => row) } });
        await expect(service.setActive(actor, 1, true)).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'LAB_NOT_READY' }] });
        expect(repo.setLabActive).not.toHaveBeenCalled();
      }
    });

    it('activates a ready lab and deactivates without any gate', async () => {
      const { service, repo } = make();
      await expect(service.setActive(actor, 1, true)).resolves.toEqual({ labId: 1, isActive: true });
      expect(repo.setLabActive).toHaveBeenCalledWith(1, true);
      fake.s.proLabDefault = [];
      await expect(service.setActive(actor, 1, false)).resolves.toEqual({ labId: 1, isActive: false });
    });
  });

  describe('updateLab, duplicate and export', () => {
    it('returns liveInstances and demands confirm for a runtime-affecting change with live instances', async () => {
      const repo = { countLabUsage: vi.fn(async () => ({ itemIds: [], activeInstances: 1, completions: 0, learnersWithProgress: 0 })) };
      const { service } = make({ repo });
      await expect(service.updateLab(actor, 1, { ramMb: 2048 })).rejects.toMatchObject({ errors: [{ code: 'LAB_IN_USE', liveInstances: 1 }] });
      const done = await service.updateLab(actor, 1, { ramMb: 2048 }, true);
      expect(done.liveInstances).toBe(1);
      expect(fake.s.writes.find((w) => w.op === 'update' && w.table === 'labs')?.values).toMatchObject({ ramMb: 2048 });
    });

    it('does not need confirm for text-only changes', async () => {
      const repo = { countLabUsage: vi.fn(async () => ({ itemIds: [], activeInstances: 3, completions: 0, learnersWithProgress: 0 })) };
      const { service } = make({ repo });
      const done = await service.updateLab(actor, 1, { description: 'New text', walkthroughMd: '# Walkthrough' });
      expect(done.liveInstances).toBe(3);
      expect(fake.s.executes).toBe(0);
    });

    it('replaces the spec on PATCH when sent', async () => {
      const { service } = make();
      await service.updateLab(actor, 1, { spec: validSpec(['a', 'b']) });
      expect(fake.s.executes).toBe(1);
    });

    it('duplicates a lab inactive with a copy name, new slug and the same spec', async () => {
      const { service } = make();
      const copy = await service.duplicateLab(actor, 1);
      const insert = fake.s.writes.find((w) => w.op === 'insert' && w.table === 'labs');
      expect(insert?.values).toMatchObject({ labName: 'Linux Basics (copy)', slug: 'c01-m01-linux-copy', isActive: false, imageId: 5 });
      expect(fake.s.executes).toBe(1);
      expect(copy.labId).toBeDefined();
    });

    it('exports the lab as a seed lab.json with the stored spec (tasks only) and walkthrough', async () => {
      const { service } = make({ repo: { findWalkthroughMd: vi.fn(async () => '# Lab 1') } });
      const out = await service.exportLab(1);
      expect(out.walkthroughMd).toBe('# Lab 1');
      expect(out.lab).toMatchObject({ slug: 'c01-m01-linux', title: 'Linux Basics', difficulty: 'Easy', image: 'base' });
      expect(out.lab.spec).toMatchObject({ version: 3, tasks: [{ id: 't1' }] });
      expect(out.lab.spec).not.toHaveProperty('steps');
    });
  });

  describe('deleteLab guards', () => {
    it('refuses a lab used by a module item (LAB_IN_USE) or with learner data (LAB_HAS_LEARNER_DATA)', async () => {
      const used = make({ repo: { countLabUsage: vi.fn(async () => ({ itemIds: [4], activeInstances: 0, learnersWithProgress: 0 })) } });
      await expect(used.service.deleteLab(actor, 1)).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'LAB_IN_USE' }] });
      const data = make({ repo: { countLabUsage: vi.fn(async () => ({ itemIds: [], activeInstances: 0, learnersWithProgress: 2 })) } });
      await expect(data.service.deleteLab(actor, 1)).rejects.toMatchObject({ errors: [{ code: 'LAB_HAS_LEARNER_DATA' }] });
      const running = make({ repo: { countLabUsage: vi.fn(async () => ({ itemIds: [], activeInstances: 1, learnersWithProgress: 0 })) } });
      await expect(running.service.deleteLab(actor, 1)).rejects.toMatchObject({ errors: [{ code: 'LAB_HAS_LEARNER_DATA' }] });
      expect(fake.s.writes.filter((w) => w.op === 'delete')).toHaveLength(0);
    });

    it('deletes an unused lab', async () => {
      const { service } = make();
      await expect(service.deleteLab(actor, 1)).resolves.toEqual({ labId: 1 });
      expect(fake.s.writes.filter((w) => w.op === 'delete' && w.table === 'labs')).toHaveLength(1);
    });
  });

  describe('testRun (setup chain)', () => {
    const chainSpec = () =>
      validSpec(['s1', 's2', 's3', 's4'], { s1: { setup: ['setup-s1'] }, s2: { setup: ['setup-s2a', 'setup-s2b'] }, s4: { setup: ['setup-s4'] } });
    const q = {
      id: 'q', title: 'Q', instructions: 'Q?', kind: 'question', setup: [], answer: { accepted: ['a'], normalize: 'trim_lower' },
      hints: [], points: 10, hintCost: 5, wrongPenalty: 2, guessPenalty: 5,
    };

    it('provisions a fresh environment when none exists, then runs earlier setups in order, the target setup and its check', async () => {
      fake.s.proLabDefault = [{ storedSpec: chainSpec() }];
      const { service, labs, checks } = make();
      const result = await service.testRun(actor, 1, { stepId: 's3' });

      expect(labs.provisionInstance).toHaveBeenCalledWith(3, 1, null, { allowInactive: true });
      expect(result).toMatchObject({ passed: true, fresh: true, instanceId: 50, stepId: 's3', ranSetupFor: ['s1', 's2'], output: 'out' });
      expect(checks.runSetup.mock.calls.map((c) => c[1])).toEqual([['setup-s1'], ['setup-s2a', 'setup-s2b']]);
      expect(checks.evaluate).toHaveBeenCalledTimes(1);
      expect(checks.evaluate).toHaveBeenCalledWith(50, expect.objectContaining({ command: 'check-s3' }));
      const lastSetup = checks.runSetup.mock.invocationCallOrder.at(-1) as number;
      expect(lastSetup).toBeLessThan(checks.evaluate.mock.invocationCallOrder[0]);
    });

    it('includes the target setup, never runs later steps, and reuses a running environment without scenario setup', async () => {
      fake.s.proLabDefault = [{ storedSpec: chainSpec() }];
      const repo = { findAnyActiveInstanceForUser: vi.fn(async () => ({ instanceId: 8, userId: 3, labId: 1, status: 'running' })) };
      const { service, labs, checks } = make({ repo });
      const result = await service.testRun(actor, 1, { stepId: 's2' });

      expect(labs.provisionInstance).not.toHaveBeenCalled();
      expect(labs.terminateInstance).not.toHaveBeenCalled();
      expect(result).toMatchObject({ fresh: false, instanceId: 8, ranSetupFor: ['s1', 's2'], terminalWsUrl: 'https://p/i/old/terminal/' });
      expect(checks.runSetup).not.toHaveBeenCalledWith(8, ['setup-s4']);
      expect(checks.evaluate).toHaveBeenCalledWith(8, expect.objectContaining({ command: 'check-s2' }));
    });

    it('reset terminates the live environment and reprovisions before the chain', async () => {
      fake.s.proLabDefault = [{ storedSpec: chainSpec() }];
      const repo = { findAnyActiveInstanceForUser: vi.fn(async () => ({ instanceId: 8, userId: 3, labId: 1, status: 'running' })) };
      const { service, labs } = make({ repo });
      const result = await service.testRun(actor, 1, { stepId: 's1', reset: true });
      expect(labs.terminateInstance).toHaveBeenCalledWith(3, 8, expect.any(String));
      expect(labs.provisionInstance).toHaveBeenCalledTimes(1);
      expect(labs.terminateInstance.mock.invocationCallOrder[0]).toBeLessThan(labs.provisionInstance.mock.invocationCallOrder[0]);
      expect(result).toMatchObject({ fresh: true, instanceId: 50, ranSetupFor: ['s1'] });
    });

    it('409s when the admin has a live environment of another lab; 404 unknown step; 422 question step; 409 without spec', async () => {
      const other = make({ repo: { findAnyActiveInstanceForUser: vi.fn(async () => ({ instanceId: 8, userId: 3, labId: 2, status: 'running' })) } });
      await expect(other.service.testRun(actor, 1, { stepId: 's1' })).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'INSTANCE_ALREADY_ACTIVE' }] });
      const { service } = make();
      await expect(service.testRun(actor, 1, { stepId: 'nope' })).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'STEP_NOT_FOUND' }] });
      const base = validSpec();
      fake.s.proLabDefault = [{ storedSpec: { ...base, tasks: [{ ...base.tasks[0], steps: [q] }] } }];
      await expect(service.testRun(actor, 1, { stepId: 'q' })).rejects.toMatchObject({ statusCode: 422 });
      fake.s.proLabDefault = [];
      await expect(service.testRun(actor, 1, { stepId: 's1' })).rejects.toMatchObject({ errors: [{ code: 'LAB_NOT_READY' }] });
    });

    it('truncates the output to 4096 characters and writes no ledger or activity rows', async () => {
      const { service } = make({ checks: { evaluate: vi.fn(async () => ({ passed: false, reason: 'not_passed', exitCode: 1, statusCode: null, durationMs: 1, stdout: 'x'.repeat(9000), stderr: 'y'.repeat(5000) })), runSetup: vi.fn() } });
      const result = await service.testRun(actor, 1, { stepId: 's1' });
      expect(result.passed).toBe(false);
      expect(result.output).toHaveLength(4096);
      expect(fake.s.writes).toHaveLength(0);
    });
  });
});

describe('AdminLabService tracks', () => {
  it('409s SINGLE_TRACK_ONLY when a track already exists and creates the first one', async () => {
    const { service } = make();
    fake.s.trackExisting = [{ trackId: 5 }];
    await expect(service.createTrack(actor, { trackName: 'Second', slug: 'second', difficultyId: 1, isPremium: false } as never))
      .rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'SINGLE_TRACK_ONLY' }] });
    expect(fake.s.writes.some((w) => w.op === 'insert')).toBe(false);

    fake.s.trackExisting = [];
    const created = await service.createTrack(actor, { trackName: 'DevOps', slug: 'devops', difficultyId: 1, isPremium: false } as never);
    expect(created.trackName).toBe('DevOps');
    expect(fake.s.writes.find((w) => w.op === 'insert' && w.table === 'tracks')?.values).toMatchObject({ isActive: true, totalLabs: 0 });
  });

  it('attaches a course at max+1 and recomputes total_labs in the same transaction', async () => {
    const { service } = make();
    fake.s.trackContentRows = [];
    await service.attachTrackContent(actor, 5, { courseId: 4, required: true });
    expect(fake.s.transactions).toBe(1);
    const insert = fake.s.writes.find((w) => w.op === 'insert' && w.table === 'track_content');
    expect(insert?.values).toMatchObject({ trackId: 5, contentType: 'course', contentId: 4, displayOrder: 1, required: true });
    expect(fake.s.writes.some((w) => w.op === 'update' && w.table === 'tracks')).toBe(true);
  });

  it('404s COURSE_NOT_FOUND for an unknown course and 409s TRACK_CONTENT_EXISTS for a duplicate', async () => {
    const { service } = make();
    fake.s.courseRows = [];
    await expect(service.attachTrackContent(actor, 5, { courseId: 99, required: true })).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'COURSE_NOT_FOUND' }] });
    fake.s.courseRows = [{ courseId: 4 }];
    fake.s.trackContentRows = [{ contentId: 4 }];
    await expect(service.attachTrackContent(actor, 5, { courseId: 4, required: true })).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'TRACK_CONTENT_EXISTS' }] });
  });

  it('404s TRACK_CONTENT_NOT_FOUND when updating or detaching a course that is not attached', async () => {
    const { service } = make();
    fake.s.trackContentRows = [];
    await expect(service.updateTrackContent(actor, 5, 4, { required: false })).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'TRACK_CONTENT_NOT_FOUND' }] });
    await expect(service.detachTrackContent(actor, 5, 4)).rejects.toMatchObject({ errors: [{ code: 'TRACK_CONTENT_NOT_FOUND' }] });
  });

  it('detaches an attached course and compacts the remaining display orders', async () => {
    const { service } = make();
    fake.s.trackContentRows = [{ contentId: 4 }, { contentId: 6 }];
    await service.detachTrackContent(actor, 5, 4);
    expect(fake.s.writes.some((w) => w.op === 'delete' && w.table === 'track_content')).toBe(true);
    expect(fake.s.writes.filter((w) => w.op === 'update' && w.table === 'track_content').length).toBeGreaterThan(0);
  });

  it('rejects a reorder that is not the exact attached set (REORDER_SET_MISMATCH) and accepts the exact set', async () => {
    const { service } = make();
    fake.s.trackContentRows = [{ contentId: 1 }, { contentId: 2 }];
    for (const bad of [[1], [1, 1], [1, 2, 3], [1, 9]]) {
      await expect(service.reorderTrackContent(actor, 5, bad)).rejects.toMatchObject({ statusCode: 422, errors: [{ code: 'REORDER_SET_MISMATCH' }] });
    }
    expect(fake.s.writes.filter((w) => w.op === 'update')).toHaveLength(0);
    await service.reorderTrackContent(actor, 5, [2, 1]);
    expect(fake.s.writes.filter((w) => w.op === 'update' && w.table === 'track_content')).toHaveLength(2);
  });

  it('404s an unknown track and 409s a taken slug on update', async () => {
    const { service } = make();
    fake.s.trackRows = [];
    await expect(service.getTrack(99)).rejects.toMatchObject({ statusCode: 404 });
    fake.s.trackRows = [trackRow()];
    fake.s.trackExisting = [{ trackId: 6 }];
    await expect(service.updateTrack(actor, 5, { slug: 'taken' })).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'SLUG_TAKEN' }] });
  });
});

describe('AdminLabService instances', () => {
  it('terminates through the orchestrator then marks the instance terminated; failures are 400 and leave the row alone', async () => {
    const { service, orchestration, repo } = make();
    await expect(service.terminateInstanceAdmin(actor, 8)).resolves.toEqual({ instanceId: 8, status: 'terminated' });
    expect(orchestration.terminateInstance).toHaveBeenCalledWith(8);
    expect(repo.updateInstanceStatus).toHaveBeenCalledWith(8, 'terminated');

    const failing = make({ orchestration: { terminateInstance: vi.fn(async () => { throw new Error('boom'); }) } });
    await expect(failing.service.terminateInstanceAdmin(actor, 8)).rejects.toMatchObject({ statusCode: 400 });
    expect(failing.repo.updateInstanceStatus).not.toHaveBeenCalled();
    const missing = make({ repo: { findInstanceById: vi.fn(async () => null) } });
    await expect(missing.service.terminateInstanceAdmin(actor, 404)).rejects.toMatchObject({ statusCode: 404 });
  });
});

