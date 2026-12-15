import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LabStepService, type LabStepServiceDeps } from '../../../src/features/labs/services/LabStepService';
import { awardKeys } from '../../../src/features/gamification/config/award-keys';

/* The service reads the ledger and the running balance straight from `db`. */
const ledger = vi.hoisted(() => ({ rows: [] as Array<{ description: string; pointsChange: number }>, balance: 40 }));

vi.mock('../../../src/app/database', () => {
  const builder = (fields?: Record<string, unknown>) => {
    const keys = fields ? Object.keys(fields) : [];
    const b = {
      from() { return b; },
      where() { return b; },
      orderBy() { return b; },
      limit() { return b; },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        const rows = keys.includes('balance') ? [{ balance: ledger.balance }] : ledger.rows;
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return b;
  };
  return { db: { select: (fields?: Record<string, unknown>) => builder(fields) } };
});
vi.mock('../../../src/features/content', () => ({
  contentResourceService: { resolveLabResources: vi.fn() },
  deleteResourcesForOwner: vi.fn(),
}));
vi.mock('../../../src/app/cache/redis', () => ({ redisClient: { set: vi.fn(), eval: vi.fn() } }));

const USER = 7;
const LAB = 1;
const INSTANCE = 42;

const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Task ${id}`, instructions: `INSTR-${id}`, kind: 'task', setup: [],
  check: { type: 'command', command: 'echo SECRET-CHECK', expect: { mode: 'exitCode', value: 0 } },
  hints: [], points: 25, hintCost: 5, wrongPenalty: 0, guessPenalty: 0, ...extra,
});

function specWith(steps: unknown[], completionBonus = 50) {
  // Questions go to their own task so both task shapes are covered.
  const isQuestion = (step: unknown) => (step as { kind: string }).kind === 'question';
  const tasks = [
    { id: 't1', title: 'Do it', instructions: 'TASK-INSTR', steps: steps.filter((step) => !isQuestion(step)) },
    { id: 't2', title: 'Answer it', instructions: '', steps: steps.filter(isQuestion) },
  ].filter((task) => task.steps.length > 0);
  return { version: 3, mode: 'guided', scenario: { intro: 'Scenario intro', setup: ['echo SCENARIO-SETUP'], verifyBrokenFirst: false }, completionBonus, tasks };
}

const s1 = task('s1', { hints: [{ id: 'h1', text: 'HINT-ONE' }, { id: 'h2', text: 'HINT-TWO' }] });
const s2 = task('s2', { setup: ['mkdir /srv/x'] });
const s3 = {
  id: 's3', title: 'Question', instructions: 'INSTR-s3', kind: 'question', setup: [],
  answer: { accepted: ['Nginx'], normalize: 'trim_lower' }, hints: [{ id: 'q1', text: 'HINT-Q' }],
  points: 10, hintCost: 3, wrongPenalty: 2, guessPenalty: 5,
};

interface ActivityRow { userId: number; activityId: number; activityType: string; details: Record<string, unknown>; createdAt: Date }

function harness(opts: { steps?: unknown[]; multiplier?: number; completionBonus?: number; lab?: unknown; flagValues?: unknown } = {}) {
  const rows: ActivityRow[] = [];
  let nextId = 1;
  const add = (activityType: string, details: Record<string, unknown>, userId = USER): number => {
    const activityId = nextId++;
    rows.push({ userId, activityId, activityType, details, createdAt: new Date() });
    return activityId;
  };
  const flagValues = 'flagValues' in opts ? opts.flagValues : specWith(opts.steps ?? [s1, s2, s3], opts.completionBonus ?? 50);
  const repo = {
    findLabById: vi.fn(async () => ('lab' in opts ? opts.lab : { labId: LAB, slug: 'C01M01L01', labName: 'Linux Lab', isActive: true })),
    findProLabByLabId: vi.fn(async () => ({ flagValues })),
    getPointsMultiplier: vi.fn(async () => opts.multiplier ?? 1),
    findInstanceForUser: vi.fn(async () => ({ instanceId: INSTANCE, userId: USER, labId: LAB, labType: 'pro_lab', status: 'running', expiresAt: new Date('2030-01-01') })),
    findAnyActiveInstanceForUser: vi.fn(async () => ({ instanceId: INSTANCE, userId: USER, labId: LAB, status: 'running', expiresAt: new Date('2030-01-01') })),
    findLabStartTime: vi.fn(async () => new Date(Date.now() - 120_000)),
    listLabActivity: vi.fn(async (u: number, labId: number, types: string[]) =>
      rows.filter((r) => r.userId === u && types.includes(r.activityType) && r.details.labId === labId)),
    findActiveInstanceForUser: vi.fn(async () => null as unknown),
    deleteActivityByIds: vi.fn(async (u: number, ids: number[]) => {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].userId === u && ids.includes(rows[i].activityId)) rows.splice(i, 1);
      }
      return ids.length;
    }),
    findLatestStageRecord: vi.fn(async (_u: number, instanceId: number, stepId: string) =>
      [...rows].reverse().find((r) => r.activityType === 'LAB_STEP_STAGED' && r.details.instanceId === instanceId && r.details.stepId === stepId) ?? null),
    insertActivity: vi.fn(async (input: { activityType: string; details: Record<string, unknown> }) => add(input.activityType, input.details)),
    updateInstanceExpiry: vi.fn(async () => undefined),
    updateInstanceStatus: vi.fn(async () => undefined),
  };
  const award = {
    withUserLock: vi.fn(async (_u: number, fn: (tx: unknown) => unknown) => fn({ tag: 'tx' })),
    apply: vi.fn(async (_tx: unknown, input: { points: number }) => ({ applied: true, historyId: 1, pointsChange: input.points, balance: 0 })),
    balance: vi.fn(async () => 100),
  };
  const deps = {
    repo,
    orchestration: {
      getInstance: vi.fn(async () => ({ terminalUrl: 'wss://t/42', services: [{ port: 8080, label: 'App', url: 'https://p/svc/8080/' }], status: 'running' })),
      assertReachable: vi.fn(async () => undefined),
    },
    vpn: { releaseAssignmentForUser: vi.fn(async () => undefined) },
    entitlement: { assertLabAccess: vi.fn(async () => undefined) },
    resources: { resolveLabResources: vi.fn(async () => ({ deck: { fileId: 3, title: 'Deck', source: 'module' }, hasWalkthrough: true })) },
    check: {
      evaluate: vi.fn(async () => ({ passed: true, reason: 'passed' })),
      runSetup: vi.fn(async () => undefined),
      readHistoryCount: vi.fn(async () => 10),
    },
    award,
    audit: { record: vi.fn(async () => undefined) },
    activity: { recordEvent: vi.fn(async (_u: number, type: string, details: Record<string, unknown>) => { add(type, details); }) },
    progress: { completeLabItems: vi.fn(async () => [201]), afterCommit: vi.fn(async () => undefined) },
    gamification: { afterLearningEvent: vi.fn(async () => undefined) },
    redis: { set: vi.fn(async () => 'OK'), eval: vi.fn(async () => 1) },
  };
  const service = new LabStepService(deps as unknown as LabStepServiceDeps);
  const mark = (activityType: string, details: Record<string, unknown> = {}, userId = USER) => add(activityType, { labId: LAB, ...details }, userId);
  const passStep = (stepId: string) => mark('LAB_STEP_PASSED', { stepId });
  const stage = (stepId: string, historyCount = 10) => mark('LAB_STEP_STAGED', { stepId, instanceId: INSTANCE, historyCount });
  return { service, deps, rows, mark, passStep, stage, award };
}

beforeEach(() => {
  vi.clearAllMocks();
  ledger.rows = [];
  ledger.balance = 40;
});

describe('LabStepService.getState', () => {
  it('reports a terminal-first surface by default and the service port when the spec sets one', async () => {
    const h = harness();
    expect((await h.service.getState(USER, LAB)).surface).toEqual({ primary: 'terminal', servicePort: null });
    const spec = { ...specWith([s1, s2, s3]), surface: { primary: 'service', servicePort: 8080 } };
    const h2 = harness({ flagValues: spec });
    expect((await h2.service.getState(USER, LAB)).surface).toEqual({ primary: 'service', servicePort: 8080 });
  });

  it('exposes each step surface: terminal by default, gui/both with the step or lab port', async () => {
    const gui = task('g1', { surface: 'gui', servicePort: 9090 });
    const both = task('g2', { surface: 'both' });
    const spec = { ...specWith([s1, gui, both]), surface: { primary: 'service', servicePort: 8080 } };
    const state = await harness({ flagValues: spec }).service.getState(USER, LAB);
    expect(state.steps.map((step) => [step.surface, step.servicePort])).toEqual([
      ['terminal', null],
      ['gui', 9090],
      ['both', 8080],
    ]);
  });

  it('derives locked, current and passed and hides the instructions of locked steps', async () => {
    const h = harness();
    h.passStep('s1');
    const state = await h.service.getState(USER, LAB);
    expect(state.steps.map((s) => s.status)).toEqual(['passed', 'current', 'locked']);
    expect(state.currentStepId).toBe('s2');
    expect(state.steps[2].instructions).toBeNull();
    expect(state.steps[1].instructions).toBe('INSTR-s2');
    expect(state.steps[1].requiresStage).toBe(true);
    expect(state.steps[0].requiresStage).toBe(false);
  });

  it('exposes tasks with their step ids, taskId per step, resources and the instance services', async () => {
    const h = harness();
    const state = await h.service.getState(USER, LAB);
    expect(state.tasks).toEqual([
      { id: 't1', title: 'Do it', instructions: 'TASK-INSTR', stepIds: ['s1', 's2'] },
      { id: 't2', title: 'Answer it', instructions: '', stepIds: ['s3'] },
    ]);
    expect(state.steps.map((step) => step.taskId)).toEqual(['t1', 't1', 't2']);
    expect(state.resources).toEqual({ deck: { fileId: 3, title: 'Deck', source: 'module' }, hasWalkthrough: true });
    expect(state.activeInstance).toMatchObject({
      terminalWsUrl: 'wss://t/42',
      services: [{ port: 8080, label: 'App', url: 'https://p/svc/8080/' }],
    });
  });

  it('has no current step once every step is passed', async () => {
    const h = harness();
    for (const id of ['s1', 's2', 's3']) h.passStep(id);
    h.mark('LAB_COMPLETED');
    const state = await h.service.getState(USER, LAB);
    expect(state.currentStepId).toBeNull();
    expect(state.completedAt).not.toBeNull();
  });

  it('returns hint text only for revealed indexes and the cost from the step', async () => {
    const h = harness();
    h.mark('LAB_HINT_REVEALED', { stepId: 's1', hintId: 'h1', hintIndex: 0 });
    const state = await h.service.getState(USER, LAB);
    expect(state.steps[0].hints).toEqual({
      total: 2, revealed: [{ hintIndex: 0, text: 'HINT-ONE' }], nextHintIndex: 1, cost: 5,
    });
    expect(state.steps[2].hints.cost).toBe(3);
    expect(JSON.stringify(state)).not.toContain('HINT-TWO');
    expect(JSON.stringify(state)).not.toContain('HINT-Q');
  });

  it('never exposes checks, setup, accepted answers or unrevealed hints', async () => {
    const h = harness();
    const json = JSON.stringify(await h.service.getState(USER, LAB));
    for (const secret of ['SECRET-CHECK', 'SCENARIO-SETUP', 'mkdir /srv/x', 'Nginx', '"accepted"', '"check"']) {
      expect(json).not.toContain(secret);
    }
  });

  it('scales points by the multiplier and reports question penalties only for question steps', async () => {
    const h = harness({ multiplier: 2 });
    const state = await h.service.getState(USER, LAB);
    expect(state.steps[0].points).toBe(50);
    expect(state.completionBonus).toBe(100);
    expect(state.totals.pointsAvailable).toBe(50 + 50 + 20 + 100);
    expect(state.steps[0].penalties).toEqual({ wrongAnswer: 0, guess: 0 });
    expect(state.steps[2].penalties).toEqual({ wrongAnswer: 2, guess: 5 });
  });

  it('sums the ledger into totals and per-step pointsAwarded', async () => {
    ledger.rows = [
      { description: `[k:${awardKeys.labStep(LAB, 's1')}] Step passed`, pointsChange: 25 },
      { description: `[k:${awardKeys.labHint(LAB, 's1', 'h1')}] Hint`, pointsChange: -5 },
      { description: `[k:${awardKeys.labWrong(LAB, 's3', 9)}] Wrong`, pointsChange: -2 },
      { description: `[k:${awardKeys.labStep(99, 's1')}] other lab`, pointsChange: 25 },
    ];
    const h = harness();
    h.passStep('s1');
    const state = await h.service.getState(USER, LAB);
    expect(state.steps[0].pointsAwarded).toBe(25);
    expect(state.totals).toMatchObject({ pointsEarned: 25, hintPenalties: 5, wrongAnswerPenalties: 2, guessPenalties: 0 });
  });

  it('reports a running instance of another lab as otherActiveInstance', async () => {
    const h = harness();
    h.deps.repo.findAnyActiveInstanceForUser.mockResolvedValue({ instanceId: 5, labId: 99, status: 'running' } as never);
    h.deps.repo.findLabById.mockImplementation((async (id: number) => ({ labId: id, labName: id === 99 ? 'Other Lab' : 'Linux Lab', isActive: true, slug: 'x' })) as never);
    const state = await h.service.getState(USER, LAB);
    expect(state.activeInstance).toBeNull();
    expect(state.otherActiveInstance).toEqual({ instanceId: 5, labId: 99, labName: 'Other Lab' });
  });

  it('throws 503 LAB_ENV_UNREACHABLE when Labs runtime is offline', async () => {
    const { AppError } = await import('../../../src/shared/errors');
    const h = harness();
    h.deps.orchestration.assertReachable.mockRejectedValueOnce(
      new AppError('Offline', 503, [{ code: 'LAB_ENV_UNREACHABLE' }]),
    );
    await expect(h.service.getState(USER, LAB)).rejects.toMatchObject({
      statusCode: 503,
      errors: [{ code: 'LAB_ENV_UNREACHABLE' }],
    });
  });

  it('reconciles missing container in another lab so it does not falsely block this lab', async () => {
    const h = harness();
    h.deps.repo.findAnyActiveInstanceForUser.mockResolvedValue({ instanceId: 5, labId: 99, status: 'running' } as never);
    h.deps.orchestration.getInstance.mockResolvedValueOnce(null as never);
    const state = await h.service.getState(USER, LAB);
    expect(state.otherActiveInstance).toBeNull();
    expect(h.deps.repo.updateInstanceStatus).toHaveBeenCalledWith(5, 'terminated');
    expect(h.deps.vpn.releaseAssignmentForUser).toHaveBeenCalledWith(USER);
  });

  it('404s an inactive or missing lab, 409s LAB_NOT_READY and LAB_MISCONFIGURED', async () => {
    await expect(harness({ lab: null }).service.getState(USER, LAB)).rejects.toMatchObject({ statusCode: 404 });
    await expect(harness({ lab: { labId: LAB, isActive: false } }).service.getState(USER, LAB)).rejects.toMatchObject({ statusCode: 404 });
    await expect(harness({ flagValues: null }).service.getState(USER, LAB)).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'LAB_NOT_READY' }] });
    await expect(harness({ flagValues: { version: 2, steps: 'bad' } }).service.getState(USER, LAB)).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'LAB_MISCONFIGURED' }] });
  });
});

describe('LabStepService.stage', () => {
  it('runs setup under the mutex, records LAB_STEP_STAGED once and releases the lock', async () => {
    const h = harness();
    h.passStep('s1');
    const result = await h.service.stage(USER, INSTANCE, 's2');
    expect(result).toMatchObject({ stepId: 's2', instanceId: INSTANCE, setupRan: true });
    expect(h.deps.check.runSetup).toHaveBeenCalledWith(INSTANCE, ['mkdir /srv/x']);
    expect(h.deps.activity.recordEvent).toHaveBeenCalledWith(USER, 'LAB_STEP_STAGED',
      expect.objectContaining({ stepId: 's2', instanceId: INSTANCE, historyCount: 10 }), expect.anything());
    expect(h.deps.redis.eval).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: a second stage returns the stored record without rerunning setup', async () => {
    const h = harness();
    h.passStep('s1');
    await h.service.stage(USER, INSTANCE, 's2');
    h.deps.check.runSetup.mockClear();
    const second = await h.service.stage(USER, INSTANCE, 's2');
    expect(second.setupRan).toBe(false);
    expect(h.deps.check.runSetup).not.toHaveBeenCalled();
    expect(h.rows.filter((r) => r.activityType === 'LAB_STEP_STAGED')).toHaveLength(1);
  });

  it('409s STEP_STAGE_IN_PROGRESS when the Redis NX lock is held and 503 when Redis fails', async () => {
    const held = harness();
    held.passStep('s1');
    held.deps.redis.set.mockResolvedValue(null as never);
    await expect(held.service.stage(USER, INSTANCE, 's2')).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'STEP_STAGE_IN_PROGRESS' }] });
    expect(held.deps.check.runSetup).not.toHaveBeenCalled();
    expect(held.deps.redis.eval).not.toHaveBeenCalled();

    const down = harness();
    down.passStep('s1');
    down.deps.redis.set.mockRejectedValue(new Error('redis down') as never);
    await expect(down.service.stage(USER, INSTANCE, 's2')).rejects.toMatchObject({ statusCode: 503, errors: [{ code: 'LAB_ENV_UNREACHABLE' }] });
  });

  it('records nothing and releases the lock when setup fails (503)', async () => {
    const h = harness();
    h.passStep('s1');
    h.deps.check.runSetup.mockRejectedValue(new Error('exec failed') as never);
    await expect(h.service.stage(USER, INSTANCE, 's2')).rejects.toMatchObject({ statusCode: 503 });
    expect(h.rows.some((r) => r.activityType === 'LAB_STEP_STAGED')).toBe(false);
    expect(h.deps.redis.eval).toHaveBeenCalledTimes(1);
  });

  it('refuses locked (STEP_LOCKED) and passed (STEP_ALREADY_PASSED) steps and 404s an unknown step', async () => {
    const h = harness();
    await expect(h.service.stage(USER, INSTANCE, 's2')).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'STEP_LOCKED' }] });
    h.passStep('s1');
    await expect(h.service.stage(USER, INSTANCE, 's1')).rejects.toMatchObject({ errors: [{ code: 'STEP_ALREADY_PASSED' }] });
    await expect(h.service.stage(USER, INSTANCE, 'nope')).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'STEP_NOT_FOUND' }] });
  });

  it('404s an instance the learner does not own and 409s one that is not running', async () => {
    const h = harness();
    h.deps.repo.findInstanceForUser.mockResolvedValue(null as never);
    await expect(h.service.stage(USER, INSTANCE, 's1')).rejects.toMatchObject({ statusCode: 404 });
    h.deps.repo.findInstanceForUser.mockResolvedValue({ instanceId: INSTANCE, labId: LAB, status: 'stopped' } as never);
    await expect(h.service.stage(USER, INSTANCE, 's1')).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'INSTANCE_NOT_RUNNING' }] });
  });
});

describe('LabStepService.check (task steps)', () => {
  it('passes a task once: awards scalePoints(points, multiplier) a single time', async () => {
    const h = harness({ multiplier: 2 });
    const first = await h.service.check(USER, INSTANCE, 's1');
    expect(first).toMatchObject({ passed: true, alreadyPassed: false, pointsAwarded: 50, nextStepId: 's2', labCompleted: false });
    expect(h.award.apply).toHaveBeenCalledTimes(1);
    expect(h.award.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: awardKeys.labStep(LAB, 's1'), points: 50, sourceType: 'lab_complete' }));
    expect(h.deps.gamification.afterLearningEvent).toHaveBeenCalledWith(USER);

    h.award.apply.mockClear();
    const second = await h.service.check(USER, INSTANCE, 's1');
    expect(second).toMatchObject({ passed: true, alreadyPassed: true, pointsAwarded: 0, xp: { delta: 0 } });
    expect(h.award.apply).not.toHaveBeenCalled();
    expect(h.rows.filter((r) => r.activityType === 'LAB_STEP_PASSED')).toHaveLength(1);
  });

  it('a practice re-check of a passed task step performs no writes at all', async () => {
    const h = harness();
    await h.service.check(USER, INSTANCE, 's1');
    h.deps.repo.insertActivity.mockClear();
    h.award.apply.mockClear();
    h.award.withUserLock.mockClear();
    h.deps.check.evaluate.mockResolvedValue({ passed: false, reason: 'not_passed' } as never);
    const result = await h.service.check(USER, INSTANCE, 's1');
    expect(result).toMatchObject({ alreadyPassed: true, passed: false, reason: 'not_passed', pointsAwarded: 0 });
    expect(h.deps.repo.insertActivity).not.toHaveBeenCalled();
    expect(h.award.apply).not.toHaveBeenCalled();
    expect(h.award.withUserLock).not.toHaveBeenCalled();
  });

  it('a failed task check records LAB_STEP_FAILED and no penalty', async () => {
    const h = harness();
    h.deps.check.evaluate.mockResolvedValue({ passed: false, reason: 'not_passed' } as never);
    const result = await h.service.check(USER, INSTANCE, 's1');
    expect(result).toMatchObject({ passed: false, reason: 'not_passed', pointsAwarded: 0, penalties: { wrongAnswer: 0, guess: 0 } });
    expect(h.award.apply).not.toHaveBeenCalled();
    expect(h.rows.some((r) => r.activityType === 'LAB_STEP_FAILED')).toBe(true);
  });

  it('409s STEP_LOCKED for a later step and STEP_NOT_STAGED for a step that needs staging', async () => {
    const h = harness();
    await expect(h.service.check(USER, INSTANCE, 's2')).rejects.toMatchObject({ errors: [{ code: 'STEP_LOCKED' }] });
    h.passStep('s1');
    await expect(h.service.check(USER, INSTANCE, 's2')).rejects.toMatchObject({ errors: [{ code: 'STEP_NOT_STAGED' }] });
    expect(h.deps.check.evaluate).not.toHaveBeenCalled();
  });

  it('an exec failure answers 503 and records nothing', async () => {
    const h = harness();
    h.deps.check.evaluate.mockRejectedValue(new Error('docker exec failed') as never);
    await expect(h.service.check(USER, INSTANCE, 's1')).rejects.toMatchObject({ statusCode: 503, errors: [{ code: 'LAB_ENV_UNREACHABLE' }] });
    expect(h.deps.repo.insertActivity).not.toHaveBeenCalled();
    expect(h.award.apply).not.toHaveBeenCalled();
    expect(h.award.withUserLock).not.toHaveBeenCalled();
  });

  it('a concurrent pass that wins the race is reported as already passed with nothing written', async () => {
    const h = harness();
    // The unlocked read sees s1 as current; by the time the lock is held another request passed it.
    h.deps.repo.listLabActivity.mockImplementation((async (_u: number, labId: number, types: string[], tx?: unknown) => {
      if (tx) return [{ activityId: 1, activityType: 'LAB_STEP_PASSED', details: { labId, stepId: 's1' }, createdAt: new Date() }];
      return h.rows.filter((r) => types.includes(r.activityType) && r.details.labId === labId);
    }) as never);
    const result = await h.service.check(USER, INSTANCE, 's1');
    expect(result).toMatchObject({ alreadyPassed: true, passed: true, pointsAwarded: 0 });
    expect(h.award.apply).not.toHaveBeenCalled();
    expect(h.deps.repo.insertActivity).not.toHaveBeenCalled();
  });
});

describe('LabStepService.check (question steps)', () => {
  const ready = () => {
    const h = harness({ steps: [s3] });
    h.stage('s3', 10);
    return h;
  };

  it('422s ANSWER_REQUIRED without an answer and 409s STEP_NOT_STAGED before staging', async () => {
    const h = ready();
    await expect(h.service.check(USER, INSTANCE, 's3')).rejects.toMatchObject({ statusCode: 422, errors: [{ code: 'ANSWER_REQUIRED' }] });
    const unstaged = harness({ steps: [s3] });
    await expect(unstaged.service.check(USER, INSTANCE, 's3', 'nginx')).rejects.toMatchObject({ errors: [{ code: 'STEP_NOT_STAGED' }] });
  });

  it('a wrong answer costs -wrongPenalty with a unique ledger key per failure', async () => {
    const h = ready();
    h.deps.check.readHistoryCount.mockResolvedValue(14 as never); // commands were run: not a guess
    const result = await h.service.check(USER, INSTANCE, 's3', 'apache');
    expect(result).toMatchObject({ passed: false, reason: 'wrong_answer', guessed: false, penalties: { wrongAnswer: 2, guess: 0 }, xp: { delta: -2 } });
    expect(h.award.apply).toHaveBeenCalledTimes(1);
    expect(h.award.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ points: -2, sourceType: 'penalty', key: expect.stringMatching(/^lab_wrong:1:s3:\d+$/) }));
  });

  it('a guessed wrong answer costs both penalties', async () => {
    const h = ready();
    h.deps.check.readHistoryCount.mockResolvedValue(10 as never); // unchanged history: guess
    const result = await h.service.check(USER, INSTANCE, 's3', 'apache');
    expect(result).toMatchObject({ guessed: true, penalties: { wrongAnswer: 2, guess: 5 }, xp: { delta: -7 } });
    expect(h.award.apply).toHaveBeenCalledTimes(2);
  });

  it('a guessed CORRECT answer still passes but pays the guess penalty', async () => {
    const h = ready();
    h.deps.check.readHistoryCount.mockResolvedValue(10 as never);
    const result = await h.service.check(USER, INSTANCE, 's3', '  NGINX ');
    expect(result).toMatchObject({ passed: true, guessed: true, pointsAwarded: 10, penalties: { wrongAnswer: 0, guess: 5 } });
    const calls = h.award.apply.mock.calls.map((c) => (c[1] as { points: number }).points);
    expect(calls).toEqual(expect.arrayContaining([10, -5]));
    expect(h.award.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: expect.stringMatching(/^lab_guess:1:s3:\d+$/) }));
  });

  it('a correct unguessed answer pays points only', async () => {
    const h = ready();
    h.deps.check.readHistoryCount.mockResolvedValue(15 as never);
    const result = await h.service.check(USER, INSTANCE, 's3', 'nginx');
    expect(result).toMatchObject({ passed: true, guessed: false, penalties: { wrongAnswer: 0, guess: 0 } });
  });

  it('a practice re-check of a passed question step evaluates nothing', async () => {
    const h = ready();
    h.deps.check.readHistoryCount.mockResolvedValue(15 as never);
    await h.service.check(USER, INSTANCE, 's3', 'nginx');
    h.deps.check.readHistoryCount.mockClear();
    h.award.apply.mockClear();
    const again = await h.service.check(USER, INSTANCE, 's3', 'wrong');
    expect(again).toMatchObject({ alreadyPassed: true, passed: true, pointsAwarded: 0 });
    expect(h.deps.check.readHistoryCount).not.toHaveBeenCalled();
    expect(h.award.apply).not.toHaveBeenCalled();
  });
});

describe('LabStepService completion', () => {
  it('pays the scaled completion bonus once, completes lab items, records LAB_COMPLETED and shortens the instance', async () => {
    const h = harness({ steps: [s1], multiplier: 2, completionBonus: 50 });
    const result = await h.service.check(USER, INSTANCE, 's1');
    expect(result.labCompleted).toBe(true);
    expect(result.completion).toMatchObject({ completionBonus: 100, completedLessonIds: [201] });
    expect(h.award.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: awardKeys.labDone(LAB), points: 100 }));
    expect(h.deps.progress.completeLabItems).toHaveBeenCalledWith(expect.anything(), USER, LAB);
    expect(h.deps.progress.afterCommit).toHaveBeenCalledWith(USER, [201]);
    expect(h.rows.filter((r) => r.activityType === 'LAB_COMPLETED')).toHaveLength(1);
    expect(h.deps.repo.updateInstanceExpiry).toHaveBeenCalledWith(INSTANCE, expect.any(Date));
    expect(result.xp.delta).toBe(50 + 100);
  });

  it('does not pay the bonus twice when a step is added later and passed after completion', async () => {
    const h = harness({ steps: [s1, task('s9')] });
    h.passStep('s1');
    h.mark('LAB_COMPLETED');
    await h.service.check(USER, INSTANCE, 's9');
    expect(h.award.apply).toHaveBeenCalledTimes(1);
    expect(h.deps.progress.completeLabItems).not.toHaveBeenCalled();
    expect(h.rows.filter((r) => r.activityType === 'LAB_COMPLETED')).toHaveLength(1);
  });

  it('a non-final step does not complete the lab', async () => {
    const h = harness();
    const result = await h.service.check(USER, INSTANCE, 's1');
    expect(result).toMatchObject({ labCompleted: false, completion: null });
    expect(h.deps.progress.completeLabItems).not.toHaveBeenCalled();
    expect(h.deps.repo.updateInstanceExpiry).not.toHaveBeenCalled();
  });
});

describe('LabStepService.resetProgress', () => {
  /** An award mock that honours the once-only key, like the real ledger. */
  function keyedAward(h: ReturnType<typeof harness>) {
    const seen = new Set<string>();
    h.award.apply.mockImplementation((async (_tx: unknown, input: { key: string; points: number }) => {
      if (seen.has(input.key) || input.points === 0) return { applied: false, historyId: null, pointsChange: 0, balance: 0 };
      seen.add(input.key);
      return { applied: true, historyId: seen.size, pointsChange: input.points, balance: 0 };
    }) as never);
  }

  it('409s LAB_ENVIRONMENT_ACTIVE while the learner has an instance of the lab and deletes nothing', async () => {
    const h = harness();
    h.passStep('s1');
    h.deps.repo.findActiveInstanceForUser.mockResolvedValue({ instanceId: INSTANCE, status: 'pending' });
    await expect(h.service.resetProgress(USER, LAB)).rejects.toMatchObject({
      statusCode: 409,
      errors: [{ code: 'LAB_ENVIRONMENT_ACTIVE' }],
    });
    expect(h.deps.repo.deleteActivityByIds).not.toHaveBeenCalled();
    expect(h.rows.filter((r) => r.activityType === 'LAB_STEP_PASSED')).toHaveLength(1);
  });

  it('clears passed, failed, hint, stage and completion rows and returns the fresh step 1 snapshot', async () => {
    const h = harness({ steps: [s1, s2] });
    h.deps.repo.findAnyActiveInstanceForUser.mockResolvedValue(null as never);
    h.stage('s1');
    h.mark('LAB_HINT_REVEALED', { stepId: 's1', hintId: 'h1' });
    h.mark('LAB_STEP_FAILED', { stepId: 's1' });
    h.passStep('s1');
    h.passStep('s2');
    h.mark('LAB_COMPLETED');
    h.rows.push({ userId: USER, activityId: 900, activityType: 'LAB_STARTED', details: { labId: LAB, instanceId: 1 }, createdAt: new Date() });
    const result = await h.service.resetProgress(USER, LAB, { ipAddress: '1.2.3.4', userAgent: 'ua' });
    expect(result.reset.removed).toEqual({ stepsPassed: 2, attempts: 1, hintsRevealed: 1, stages: 1, completions: 1 });
    expect(result.reset).toMatchObject({ labId: LAB, wasCompleted: true });
    expect(h.rows.map((r) => r.activityType)).toEqual(['LAB_STARTED']);
    expect(result.state.completedAt).toBeNull();
    expect(result.state.currentStepId).toBe('s1');
    expect(result.state.steps.map((step) => step.status)).toEqual(['current', 'locked']);
    expect(result.state.environmentStale).toBe(false);
    expect(h.deps.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ adminUserId: USER, action: 'reset_lab_progress', targetType: 'lab', targetId: LAB, ipAddress: '1.2.3.4', userAgent: 'ua' }),
    );
  });

  it('flags xpAlreadyAwarded from the ledger and never touches the ledger itself', async () => {
    const h = harness({ steps: [s1] });
    ledger.rows = [{ description: `[k:${awardKeys.labDone(LAB)}] Lab completed`, pointsChange: 50 }];
    h.passStep('s1');
    h.mark('LAB_COMPLETED');
    const result = await h.service.resetProgress(USER, LAB);
    expect(result.reset).toMatchObject({ wasCompleted: true, xpAlreadyAwarded: true });
    expect(h.award.apply).not.toHaveBeenCalled();

    const fresh = harness({ steps: [s1] });
    ledger.rows = [];
    expect((await fresh.service.resetProgress(USER, LAB)).reset).toMatchObject({ wasCompleted: false, xpAlreadyAwarded: false });
  });

  it('does not pay step XP or the completion bonus again when the lab is re-completed after a reset', async () => {
    const h = harness({ steps: [s1], completionBonus: 50 });
    keyedAward(h);
    const first = await h.service.check(USER, INSTANCE, 's1');
    expect(first.xp.delta).toBe(25 + 50);
    expect(first.completion).toMatchObject({ completionBonus: 50, bonusAwarded: 50 });

    await h.service.resetProgress(USER, LAB);
    expect(h.rows.filter((r) => r.activityType === 'LAB_COMPLETED')).toHaveLength(0);

    const again = await h.service.check(USER, INSTANCE, 's1');
    expect(again.passed).toBe(true);
    expect(again.pointsAwarded).toBe(0);
    expect(again.xp.delta).toBe(0);
    expect(again.labCompleted).toBe(true);
    expect(again.completion).toMatchObject({ completionBonus: 50, bonusAwarded: 0 });
    expect(h.rows.filter((r) => r.activityType === 'LAB_COMPLETED')).toHaveLength(1);
    const keys = h.award.apply.mock.calls.map((call) => (call[1] as { key: string }).key);
    expect(keys.filter((key) => key === awardKeys.labDone(LAB))).toHaveLength(2);
  });

  it('leaves other learners and other labs untouched', async () => {
    const h = harness({ steps: [s1, s2] });
    h.deps.repo.findAnyActiveInstanceForUser.mockResolvedValue(null as never);
    h.passStep('s1');
    h.mark('LAB_STEP_PASSED', { stepId: 's1' }, 99);
    h.mark('LAB_COMPLETED', {}, 99);
    h.rows.push({ userId: USER, activityId: 901, activityType: 'LAB_STEP_PASSED', details: { labId: 2, stepId: 's1' }, createdAt: new Date() });
    await h.service.resetProgress(USER, LAB);
    expect(h.rows.filter((r) => r.userId === 99)).toHaveLength(2);
    expect(h.rows.filter((r) => r.userId === USER).map((r) => r.activityId)).toEqual([901]);
    expect(h.deps.repo.deleteActivityByIds).toHaveBeenCalledWith(USER, expect.any(Array), expect.anything());
  });

  it('applies the lab entitlement check: a lab the learner cannot access is not reset', async () => {
    const h = harness();
    h.passStep('s1');
    h.deps.entitlement.assertLabAccess.mockRejectedValue(Object.assign(new Error('forbidden'), { statusCode: 403 }));
    await expect(h.service.resetProgress(USER, LAB)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.deps.repo.deleteActivityByIds).not.toHaveBeenCalled();
    h.deps.entitlement.assertLabAccess.mockResolvedValue(undefined);
    h.deps.repo.findLabById.mockResolvedValue(null);
    await expect(h.service.resetProgress(USER, LAB)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('LabStepService environmentStale', () => {
  it('is false with no passed steps and true with passed steps and no active instance', async () => {
    const h = harness();
    h.deps.repo.findAnyActiveInstanceForUser.mockResolvedValue(null as never);
    expect((await h.service.getState(USER, LAB)).environmentStale).toBe(false);
    h.passStep('s1');
    expect((await h.service.getState(USER, LAB)).environmentStale).toBe(true);
  });

  it('is true when the active instance is not the one the steps were passed on, false when it is', async () => {
    const h = harness();
    h.mark('LAB_STEP_PASSED', { stepId: 's1', instanceId: 999 });
    expect((await h.service.getState(USER, LAB)).environmentStale).toBe(true);
    const same = harness();
    same.mark('LAB_STEP_PASSED', { stepId: 's1', instanceId: INSTANCE });
    expect((await same.service.getState(USER, LAB)).environmentStale).toBe(false);
  });

  it('is false once the lab is completed', async () => {
    const h = harness({ steps: [s1] });
    h.deps.repo.findAnyActiveInstanceForUser.mockResolvedValue(null as never);
    h.passStep('s1');
    h.mark('LAB_COMPLETED');
    expect((await h.service.getState(USER, LAB)).environmentStale).toBe(false);
  });
});

describe('completion bonus single source of truth', () => {
  it('shows, totals and pays spec.completionBonus scaled by the difficulty multiplier, for every multiplier', async () => {
    for (const [multiplier, expected] of [[1, 20], [1.25, 25], [1.5, 30]] as const) {
      const display = harness({ steps: [task('s1', { points: 10 })], completionBonus: 20, multiplier });
      const state = await display.service.getState(USER, LAB);
      expect(state.completionBonus).toBe(expected);
      expect(state.totals.pointsAvailable).toBe(Math.round(10 * multiplier) + expected);

      const paid = harness({ steps: [task('s1', { points: 10 })], completionBonus: 20, multiplier });
      const result = await paid.service.check(USER, INSTANCE, 's1');
      expect(result.completion?.completionBonus).toBe(expected);
      expect(paid.award.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: awardKeys.labDone(LAB), points: expected }));
    }
  });
});

describe('LabStepService.revealHint', () => {
  it('reveals hint 0 for -hintCost and records LAB_HINT_REVEALED', async () => {
    const h = harness();
    const result = await h.service.revealHint(USER, LAB, 's1', 0);
    expect(result).toMatchObject({ stepId: 's1', hintIndex: 0, text: 'HINT-ONE', alreadyRevealed: false, penaltyApplied: 5, remaining: 1, xp: { delta: -5 } });
    expect(h.award.apply).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: awardKeys.labHint(LAB, 's1', 'h1'), points: -5, sourceType: 'penalty' }));
    expect(h.deps.activity.recordEvent).toHaveBeenCalledWith(USER, 'LAB_HINT_REVEALED', expect.objectContaining({ hintId: 'h1', penalty: 5 }), expect.anything());
  });

  it('409s HINT_OUT_OF_ORDER when an earlier hint is unrevealed and charges nothing', async () => {
    const h = harness();
    await expect(h.service.revealHint(USER, LAB, 's1', 1)).rejects.toMatchObject({ statusCode: 409, errors: [{ code: 'HINT_OUT_OF_ORDER' }] });
    expect(h.award.apply).not.toHaveBeenCalled();
  });

  it('a hint that is already revealed returns its text with no penalty and no write', async () => {
    const h = harness();
    await h.service.revealHint(USER, LAB, 's1', 0);
    h.award.apply.mockClear();
    h.deps.activity.recordEvent.mockClear();
    const again = await h.service.revealHint(USER, LAB, 's1', 0);
    expect(again).toMatchObject({ alreadyRevealed: true, penaltyApplied: 0, text: 'HINT-ONE', xp: { delta: 0 } });
    expect(h.award.apply).not.toHaveBeenCalled();
    expect(h.deps.activity.recordEvent).not.toHaveBeenCalled();
  });

  it('404s HINT_NOT_FOUND past the last hint and STEP_NOT_FOUND for an unknown step', async () => {
    const h = harness();
    await expect(h.service.revealHint(USER, LAB, 's1', 3)).rejects.toMatchObject({ statusCode: 404, errors: [{ code: 'HINT_NOT_FOUND' }] });
    await expect(h.service.revealHint(USER, LAB, 'nope', 0)).rejects.toMatchObject({ errors: [{ code: 'STEP_NOT_FOUND' }] });
  });

  it('409s STEP_LOCKED for a step that is not reachable yet, but allows a passed step', async () => {
    const h = harness({ steps: [s1, s3] });
    await expect(h.service.revealHint(USER, LAB, 's3', 0)).rejects.toMatchObject({ errors: [{ code: 'STEP_LOCKED' }] });
    h.passStep('s1');
    await expect(h.service.revealHint(USER, LAB, 's1', 0)).resolves.toMatchObject({ alreadyRevealed: false });
  });
});
