import { describe, expect, it } from 'vitest';
import {
  labSpecV3Schema,
  labStepCheckSchema,
  isLabReady,
  labStepSchema,
  lintLabSpec,
  parseLabSpec,
} from '../../../src/features/labs/validators/lab-spec.validator';
import type { LabSpecV3 } from '../../../src/features/labs/dto/lab-spec.dto';

function taskStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'step_1',
    title: 'Create the report',
    instructions: 'Write `free -m` into /workspace/report.txt.',
    kind: 'task',
    check: { type: 'command', command: 'test -s /workspace/report.txt', expect: { mode: 'exitCode', value: 0 } },
    hints: [{ id: 'h1', text: 'Use output redirection.' }],
    points: 25,
    ...overrides,
  };
}

function questionStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q-1',
    title: 'Which PID?',
    instructions: 'Find the PID of the rogue worker.',
    kind: 'question',
    answer: { accepted: ['1234'] },
    points: 10,
    ...overrides,
  };
}

function task(steps: unknown[], id = 't1'): Record<string, unknown> {
  return { id, title: `Task ${id}`, steps };
}

/** Wraps the steps in one task `t1` unless `overrides.tasks` is given. */
function spec(steps: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 3, mode: 'guided', scenario: {}, tasks: [task(steps)], ...overrides };
}

const stepsOf = (parsed: { tasks: Array<{ steps: unknown[] }> }) => parsed.tasks[0].steps as Array<Record<string, unknown>>;

function issuesOf(result: { success: boolean; error?: { issues: Array<{ path: (string | number)[]; message: string }> } }) {
  return (result.error?.issues ?? []).map((issue) => `${issue.path.join('.')}: ${issue.message}`);
}

describe('labSpecV3Schema', () => {
  it('accepts a minimal spec and applies defaults', () => {
    const parsed = labSpecV3Schema.parse(spec([taskStep(), questionStep()]));
    expect(parsed.scenario).toEqual({ intro: '', setup: [], verifyBrokenFirst: false });
    expect(parsed.tasks[0].instructions).toBe('');
    expect(stepsOf(parsed)[0].setup).toEqual([]);
    expect(stepsOf(parsed)[0].check).toMatchObject({ timeoutMs: 15000 });
    expect(stepsOf(parsed)[1].hints).toEqual([]);
    expect(stepsOf(parsed)[1].answer).toEqual({ accepted: ['1234'], normalize: 'trim_lower' });
  });

  it('rejects unknown keys at every level (strict)', () => {
    expect(labSpecV3Schema.safeParse({ ...spec([taskStep()]), extra: 1 }).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep({ xp: 50 })])).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { scenario: { intro: '', secret: 'x' } })).success).toBe(false);
    expect(
      labStepCheckSchema.safeParse({ type: 'command', command: 'true', expect: { mode: 'exitCode', value: 0 }, passed: true })
        .success,
    ).toBe(false);
  });

  it('requires version 3, a known mode, 1..20 tasks and 1..20 steps per task', () => {
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { version: 2 })).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { mode: 'ctf' })).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([])).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { tasks: [] })).success).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => taskStep({ id: `s${i}` }));
    expect(labSpecV3Schema.safeParse(spec(many)).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec(many.slice(0, 20))).success).toBe(true);
    const tasks = Array.from({ length: 21 }, (_, i) => task([taskStep({ id: `s${i}` })], `t${i}`));
    expect(labSpecV3Schema.safeParse(spec([], { tasks })).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([], { tasks: tasks.slice(0, 20) })).success).toBe(true);
  });

  it('limits a lab to 100 steps in total', () => {
    const tasks = Array.from({ length: 6 }, (_, t) =>
      task(Array.from({ length: 17 }, (_, i) => taskStep({ id: `t${t}-s${i}` })), `t${t}`),
    );
    expect(issuesOf(labSpecV3Schema.safeParse(spec([], { tasks })))).toContain(
      'tasks: A lab can have at most 100 steps in total.',
    );
    const ok = Array.from({ length: 5 }, (_, t) =>
      task(Array.from({ length: 20 }, (_, i) => taskStep({ id: `t${t}-s${i}` })), `t${t}`),
    );
    expect(labSpecV3Schema.safeParse(spec([], { tasks: ok })).success).toBe(true);
  });

  it('rejects duplicate step ids, also across tasks, and duplicate task ids', () => {
    expect(issuesOf(labSpecV3Schema.safeParse(spec([taskStep(), taskStep()])))).toContain(
      'tasks: Step ids must be unique across the lab.',
    );
    const across = spec([], { tasks: [task([taskStep()], 't1'), task([taskStep()], 't2')] });
    expect(issuesOf(labSpecV3Schema.safeParse(across))).toContain('tasks: Step ids must be unique across the lab.');
    const sameTask = spec([], { tasks: [task([taskStep({ id: 'a' })], 't1'), task([taskStep({ id: 'b' })], 't1')] });
    expect(issuesOf(labSpecV3Schema.safeParse(sameTask))).toContain('tasks: Task ids must be unique.');
  });

  it('bounds task titles and instructions', () => {
    const withTask = (overrides: Record<string, unknown>) =>
      labSpecV3Schema.safeParse(spec([], { tasks: [{ ...task([taskStep()]), ...overrides }] })).success;
    expect(withTask({ title: 'two\nlines' })).toBe(false);
    expect(withTask({ title: 'x'.repeat(121) })).toBe(false);
    expect(withTask({ instructions: 'x'.repeat(20001) })).toBe(false);
    expect(withTask({ instructions: 'Read first.' })).toBe(true);
  });

  it('accepts verifyBrokenFirst for break_fix only', () => {
    const scenario = { verifyBrokenFirst: true };
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { mode: 'break_fix', scenario })).success).toBe(true);
    expect(issuesOf(labSpecV3Schema.safeParse(spec([taskStep()], { scenario })))).toContain(
      'scenario.verifyBrokenFirst: verifyBrokenFirst only applies to break_fix labs.',
    );
  });

  it('validates step and hint ids', () => {
    for (const id of ['Step1', '-a', 'a b', '', 'a'.repeat(65), 'a.b']) {
      expect(labStepSchema.safeParse(taskStep({ id })).success).toBe(false);
    }
    for (const id of ['a', '0', 'checkpoint_1_ps', 'q-1', 'a'.repeat(64)]) {
      expect(labStepSchema.safeParse(taskStep({ id })).success).toBe(true);
    }
    expect(labStepSchema.safeParse(taskStep({ hints: [{ id: 'H1', text: 'x' }] })).success).toBe(false);
  });

  it('rejects duplicate hint ids and more than 5 hints', () => {
    const duplicate = labStepSchema.safeParse(
      taskStep({ hints: [{ id: 'h1', text: 'a' }, { id: 'h1', text: 'b' }] }),
    );
    expect(issuesOf(duplicate)).toContain('hints: Hint ids must be unique.');
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `h${i}`, text: 'x' }));
    expect(labStepSchema.safeParse(taskStep({ hints: six })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ hints: [{ id: 'h1', text: '   ' }] })).success).toBe(false);
  });

  it('enforces task XOR question', () => {
    expect(issuesOf(labStepSchema.safeParse(taskStep({ check: undefined })))).toContain('check: Task steps need a check.');
    expect(issuesOf(labStepSchema.safeParse(taskStep({ answer: { accepted: ['x'] } })))).toContain(
      'answer: Task steps cannot have answers.',
    );
    expect(issuesOf(labStepSchema.safeParse(questionStep({ answer: undefined })))).toContain(
      'answer: Question steps need accepted answers.',
    );
    expect(
      issuesOf(
        labStepSchema.safeParse(
          questionStep({ check: { type: 'command', command: 'true', expect: { mode: 'exitCode', value: 0 } } }),
        ),
      ),
    ).toContain('check: Question steps cannot have a check.');
  });

  it('bounds titles, instructions, points, setup and answers', () => {
    expect(labStepSchema.safeParse(taskStep({ title: 'two\nlines' })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ title: 'x'.repeat(121) })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ instructions: '  ' })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ instructions: 'x'.repeat(20001) })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ points: -1 })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ points: 1001 })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ points: 2.5 })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ setup: Array.from({ length: 11 }, () => 'true') })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ setup: ['x'.repeat(4001)] })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ setup: [''] })).success).toBe(false);
    expect(labStepSchema.safeParse(questionStep({ answer: { accepted: [] } })).success).toBe(false);
    expect(
      labStepSchema.safeParse(questionStep({ answer: { accepted: Array.from({ length: 21 }, () => 'a') } })).success,
    ).toBe(false);
    expect(labStepSchema.safeParse(questionStep({ answer: { accepted: ['a'], normalize: 'fuzzy' } })).success).toBe(
      false,
    );
  });

  it('bounds scenario intro and setup', () => {
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { scenario: { intro: 'x'.repeat(20001) } })).success).toBe(false);
    expect(
      labSpecV3Schema.safeParse(spec([taskStep()], { scenario: { setup: Array.from({ length: 21 }, () => 'true') } }))
        .success,
    ).toBe(false);
  });
});

describe('labStepCheckSchema', () => {
  const command = (overrides: Record<string, unknown> = {}) => ({
    type: 'command',
    command: 'true',
    expect: { mode: 'exitCode', value: 0 },
    ...overrides,
  });

  it('command: exit code 0..255 only, NUL bytes and empty commands rejected', () => {
    expect(labStepCheckSchema.safeParse(command()).success).toBe(true);
    expect(labStepCheckSchema.safeParse(command({ expect: { mode: 'exitCode', value: 256 } })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(command({ expect: { mode: 'contains', value: 'x' } })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(command({ command: 'echo \u0000' })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(command({ command: '' })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(command({ command: 'x'.repeat(8001) })).success).toBe(false);
  });

  it('timeouts are 1..60 s and default to 15 s', () => {
    expect(labStepCheckSchema.parse(command()).timeoutMs).toBe(15000);
    expect(labStepCheckSchema.safeParse(command({ timeoutMs: 999 })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(command({ timeoutMs: 60001 })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(command({ timeoutMs: 60000 })).success).toBe(true);
  });

  it('output: content matchers only; regex must compile; numeric op defaults to eq', () => {
    const output = (expect: unknown) => ({ type: 'output', command: 'cat /x', expect });
    expect(labStepCheckSchema.safeParse(output({ mode: 'exact', value: '' })).success).toBe(true);
    expect(labStepCheckSchema.safeParse(output({ mode: 'contains', value: '' })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(output({ mode: 'regex', value: '^ok$' })).success).toBe(true);
    expect(labStepCheckSchema.safeParse(output({ mode: 'regex', value: '(' })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(output({ mode: 'exitCode', value: 0 })).success).toBe(false);
    const numeric = labStepCheckSchema.parse(output({ mode: 'numeric', value: 3 }));
    expect(numeric.expect).toEqual({ mode: 'numeric', value: 3, op: 'eq' });
    expect(labStepCheckSchema.safeParse(output({ mode: 'numeric', value: Infinity })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(output({ mode: 'numeric', value: 1, op: 'approx' })).success).toBe(false);
  });

  it('file: absolute path without quotes/$/backticks/newlines; exit code limited to 0 or 1', () => {
    const file = (overrides: Record<string, unknown>) => ({
      type: 'file',
      path: '/etc/app/config.env',
      expect: { mode: 'exitCode', value: 0 },
      ...overrides,
    });
    expect(labStepCheckSchema.safeParse(file({})).success).toBe(true);
    expect(labStepCheckSchema.safeParse(file({ expect: { mode: 'exitCode', value: 1 } })).success).toBe(true);
    expect(labStepCheckSchema.safeParse(file({ expect: { mode: 'exitCode', value: 2 } })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(file({ expect: { mode: 'contains', value: 'STATUS=active' } })).success).toBe(
      true,
    );
    for (const bad of ['relative/path', "/tmp/a'b", '/tmp/a"b', '/tmp/$HOME', '/tmp/`id`', '/tmp/a\nb', '/']) {
      expect(labStepCheckSchema.safeParse(file({ path: bad })).success).toBe(false);
    }
  });

  it('http: path allowlist, port 1..65535 (default 80), status 100..599', () => {
    const http = (overrides: Record<string, unknown>) => ({
      type: 'http',
      path: '/health',
      expect: { mode: 'numeric', value: 200 },
      ...overrides,
    });
    expect(labStepCheckSchema.parse(http({}))).toMatchObject({ port: 80, expect: { op: 'eq' } });
    expect(labStepCheckSchema.safeParse(http({ path: '/api/v1/items?x=1&y=%20' })).success).toBe(true);
    for (const bad of ['health', '/a b', '/a;rm', '/a$(id)', 'http://evil.example/']) {
      expect(labStepCheckSchema.safeParse(http({ path: bad })).success).toBe(false);
    }
    expect(labStepCheckSchema.safeParse(http({ port: 0 })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(http({ port: 65536 })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(http({ expect: { mode: 'numeric', value: 99 } })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(http({ expect: { mode: 'numeric', value: 600 } })).success).toBe(false);
    expect(labStepCheckSchema.safeParse(http({ expect: { mode: 'contains', value: 'ok' } })).success).toBe(false);
  });

  it('rejects unknown check types', () => {
    expect(labStepCheckSchema.safeParse({ type: 'sql', command: 'select 1', expect: { mode: 'exitCode', value: 0 } }).success).toBe(
      false,
    );
  });
});

describe('parseLabSpec', () => {
  it('returns missing for null, undefined and an empty object', () => {
    expect(parseLabSpec(null)).toEqual({ kind: 'missing' });
    expect(parseLabSpec(undefined)).toEqual({ kind: 'missing' });
    expect(parseLabSpec({})).toEqual({ kind: 'missing' });
  });

  it('treats pre-v3 specs and the old checkpoint map as invalid', () => {
    const v2 = parseLabSpec({ version: 2, mode: 'guided', scenario: {}, steps: [taskStep()] });
    expect(v2).toEqual({ kind: 'invalid', issues: [{ path: 'version', message: 'Unsupported spec version; expected 3.' }] });
    expect(parseLabSpec({ checkpoint_1_ps: 'lab01-checkpoint-1-ps' }).kind).toBe('invalid');
  });

  it('returns v3 with defaults and a derived flat step list carrying taskId (also when double-encoded)', () => {
    const raw = spec([], {
      tasks: [task([taskStep({ id: 'a' }), questionStep({ id: 'b' })], 't1'), task([taskStep({ id: 'c' })], 't2')],
    });
    const parsed = parseLabSpec(raw);
    expect(parsed.kind).toBe('v3');
    if (parsed.kind === 'v3') {
      expect(parsed.spec.steps.map((step) => [step.id, step.taskId])).toEqual([
        ['a', 't1'],
        ['b', 't1'],
        ['c', 't2'],
      ]);
      expect(parsed.spec.steps[0].setup).toEqual([]);
      expect(parsed.spec.tasks).toHaveLength(2);
    }
    expect(parseLabSpec(JSON.stringify(raw)).kind).toBe('v3');
  });

  it('returns invalid with issues for a broken spec, arrays and scalars', () => {
    const broken = parseLabSpec(spec([taskStep({ check: undefined })]));
    expect(broken.kind).toBe('invalid');
    if (broken.kind === 'invalid') {
      expect(broken.issues).toContainEqual({ path: 'tasks.0.steps.0.check', message: 'Task steps need a check.' });
    }
    expect(parseLabSpec([1, 2]).kind).toBe('invalid');
    expect(parseLabSpec(42).kind).toBe('invalid');
    expect(parseLabSpec('{not json').kind).toBe('invalid');
    expect(parseLabSpec({ a: 'x', b: 2 }).kind).toBe('invalid');
  });

  it('never throws', () => {
    for (const raw of [Symbol('x'), () => 1, new Date(), { version: 3 }, { version: 3, tasks: 'x' }]) {
      expect(() => parseLabSpec(raw)).not.toThrow();
    }
  });
});

describe('isLabReady', () => {
  const valid = spec([taskStep()]);

  it('is true only for a valid v3 spec with an active image', () => {
    expect(isLabReady({ flagValues: valid, imageId: 1, imageIsActive: true })).toBe(true);
  });

  it('is false without an image, with an inactive image, or without a valid v3 spec', () => {
    expect(isLabReady({ flagValues: valid, imageId: null, imageIsActive: null })).toBe(false);
    expect(isLabReady({ flagValues: valid, imageId: 1, imageIsActive: false })).toBe(false);
    expect(isLabReady({ flagValues: null, imageId: 1, imageIsActive: true })).toBe(false);
    expect(isLabReady({ flagValues: spec([taskStep({ check: undefined })]), imageId: 1, imageIsActive: true })).toBe(false);
    expect(isLabReady({ flagValues: { version: 2 }, imageId: 1, imageIsActive: true })).toBe(false);
  });
});

describe('gamification values on lab steps and spec', () => {
  it('applies authoring defaults for omitted question-step values and the completion bonus', () => {
    const parsed = labSpecV3Schema.parse(spec([questionStep()]));
    expect(parsed.completionBonus).toBe(50);
    expect(stepsOf(parsed)[0]).toMatchObject({ hintCost: 5, wrongPenalty: 2, guessPenalty: 5 });
  });

  it('defaults task-step penalties to 0 while keeping the hint cost default', () => {
    const parsed = labStepSchema.parse(taskStep());
    expect(parsed).toMatchObject({ hintCost: 5, wrongPenalty: 0, guessPenalty: 0 });
  });

  it('keeps explicit values', () => {
    const parsed = labStepSchema.parse(questionStep({ hintCost: 0, wrongPenalty: 7, guessPenalty: 0 }));
    expect(parsed).toMatchObject({ hintCost: 0, wrongPenalty: 7, guessPenalty: 0 });
    expect(labSpecV3Schema.parse(spec([questionStep()], { completionBonus: 0 })).completionBonus).toBe(0);
  });

  it('rejects hint costs outside 0..1000', () => {
    expect(labStepSchema.safeParse(taskStep({ hintCost: -1 })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ hintCost: 1001 })).success).toBe(false);
    expect(labStepSchema.safeParse(taskStep({ hintCost: 1000 })).success).toBe(true);
  });

  it('rejects penalties outside 0..1000', () => {
    expect(labStepSchema.safeParse(questionStep({ wrongPenalty: -1 })).success).toBe(false);
    expect(labStepSchema.safeParse(questionStep({ guessPenalty: 1001 })).success).toBe(false);
  });

  it('rejects a completion bonus above 10000', () => {
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { completionBonus: 10001 })).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { completionBonus: 10000 })).success).toBe(true);
  });

  it('rejects the retired generic "penalty" key (strict)', () => {
    expect(labStepSchema.safeParse(taskStep({ penalty: 3 })).success).toBe(false);
  });
});

describe('surface (environment view)', () => {
  it('is optional and absent specs stay terminal first', () => {
    const parsed = labSpecV3Schema.parse(spec([taskStep()]));
    expect(parsed).not.toHaveProperty('surface');
  });

  it('accepts a service-first view with a port and defaults primary to terminal', () => {
    expect(labSpecV3Schema.parse(spec([taskStep()], { surface: { primary: 'service', servicePort: 8080 } })).surface).toEqual({
      primary: 'service',
      servicePort: 8080,
    });
    expect(labSpecV3Schema.parse(spec([taskStep()], { surface: {} })).surface).toEqual({ primary: 'terminal' });
  });

  it('rejects a service-first view without a port, a bad port and unknown keys', () => {
    expect(
      issuesOf(labSpecV3Schema.safeParse(spec([taskStep()], { surface: { primary: 'service' } })) as never),
    ).toEqual(['surface.servicePort: Choose the web service port that opens first.']);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { surface: { primary: 'service', servicePort: 70000 } })).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { surface: { primary: 'tab' } })).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep()], { surface: { primary: 'terminal', extra: 1 } })).success).toBe(false);
  });

  it('warns when the port is not exposed by the image, and only when ports are known', () => {
    const parsed = labSpecV3Schema.parse(spec([taskStep()], { surface: { primary: 'service', servicePort: 8080 } })) as LabSpecV3;
    expect(lintLabSpec(parsed)).toEqual([]);
    expect(lintLabSpec(parsed, [8080])).toEqual([]);
    expect(lintLabSpec(parsed, [3000])).toEqual([
      'Environment view port 8080 is not an exposed port of the lab image',
    ]);
  });

  it('round-trips through parseLabSpec', () => {
    const parsed = parseLabSpec(spec([taskStep()], { surface: { primary: 'service', servicePort: 9090 } }));
    expect(parsed.kind).toBe('v3');
    if (parsed.kind === 'v3') expect(parsed.spec.surface).toEqual({ primary: 'service', servicePort: 9090 });
  });
});

describe('step surface (per-step view)', () => {
  it('is optional: absent steps stay terminal', () => {
    expect(stepsOf(labSpecV3Schema.parse(spec([taskStep()])))[0]).not.toHaveProperty('surface');
  });

  it('accepts terminal, gui and both with a step port or the lab view port', () => {
    const byStep = labSpecV3Schema.parse(
      spec([taskStep({ surface: 'gui', servicePort: 8080 }), taskStep({ id: 's2', surface: 'terminal' })]),
    );
    expect(stepsOf(byStep)[0]).toMatchObject({ surface: 'gui', servicePort: 8080 });
    const byLab = labSpecV3Schema.safeParse(
      spec([taskStep({ surface: 'both' })], { surface: { primary: 'service', servicePort: 8080 } }),
    );
    expect(byLab.success).toBe(true);
  });

  it('requires a port for gui and both steps, but not for terminal steps', () => {
    expect(issuesOf(labSpecV3Schema.safeParse(spec([taskStep({ surface: 'gui' })])) as never)).toEqual([
      'tasks.0.steps.0.servicePort: Web UI steps need a service port: set one on the step or on the lab environment view.',
    ]);
    expect(labSpecV3Schema.safeParse(spec([taskStep({ surface: 'both' })])).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep({ surface: 'terminal' })])).success).toBe(true);
  });

  it('rejects an unknown surface and a bad port', () => {
    expect(labSpecV3Schema.safeParse(spec([taskStep({ surface: 'browser' })])).success).toBe(false);
    expect(labSpecV3Schema.safeParse(spec([taskStep({ surface: 'gui', servicePort: 0 })])).success).toBe(false);
  });

  it('warns when the step port is not exposed by the image', () => {
    const parsed = labSpecV3Schema.parse(spec([taskStep({ surface: 'gui', servicePort: 9000 })])) as LabSpecV3;
    expect(lintLabSpec(parsed, [8080])).toEqual(['Step step_1 web UI port 9000 is not an exposed port of the lab image']);
    expect(lintLabSpec(parsed, [9000])).toEqual([]);
  });

  it('round-trips through parseLabSpec', () => {
    const parsed = parseLabSpec(spec([taskStep({ surface: 'both', servicePort: 8080 })]));
    expect(parsed.kind).toBe('v3');
    if (parsed.kind === 'v3') expect(parsed.spec.steps[0]).toMatchObject({ surface: 'both', servicePort: 8080 });
  });
});

describe('lintLabSpec', () => {
  it('warns about steps without hints, step setup and zero total points', () => {
    const parsed = labSpecV3Schema.parse(
      spec([taskStep({ hints: [], points: 0, setup: ['systemctl stop nginx'] }), questionStep({ points: 0 })]),
    ) as LabSpecV3;
    expect(lintLabSpec(parsed)).toEqual([
      'Step step_1 has no hints',
      'Step step_1 setup runs on every stage of a new environment',
      'Step q-1 has no hints',
      'Total points is 0',
    ]);
  });

  it('returns no warnings for a well-formed spec', () => {
    expect(lintLabSpec(labSpecV3Schema.parse(spec([taskStep()])) as LabSpecV3)).toEqual([]);
  });

  it('warns about a task step with a guess penalty', () => {
    const parsed = labSpecV3Schema.parse(spec([taskStep({ guessPenalty: 3 })])) as LabSpecV3;
    expect(lintLabSpec(parsed)).toEqual([
      'Step step_1 has a wrong-answer or guess penalty but is a task step',
    ]);
  });
});
