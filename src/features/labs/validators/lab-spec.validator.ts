import { z } from 'zod';
import type { LabSpec, LabSpecIssue, LabSpecV3, LabStepFlat, ParsedLabSpec } from '../dto/lab-spec.dto';
import { CONTENT_DEFAULTS } from '../../gamification/config/content-defaults';

/**
 * Zod contract for the lab spec v3 (tasks -> steps) stored in `pro_labs.flag_values`
 * (contract §3). Admin input and seed files are parsed with the same
 * schemas: unknown keys are rejected (`strict`), every string is bounded and
 * defaults are applied, so a stored spec always has the full shape.
 */

const MAX_TASKS = 20;
const MAX_STEPS_PER_TASK = 20;
const MAX_STEPS_PER_LAB = 100;

const STEP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const stepIdSchema = z.string().regex(STEP_ID_PATTERN, 'Use lowercase letters, numbers, "_" or "-".');

/** A shell command run inside the learner's own lab environment via Labs /exec. */
const shellCommand = (max: number) =>
  z
    .string()
    .min(1, 'Command cannot be empty.')
    .max(max, `Command must be at most ${max} characters.`)
    .refine((v) => !v.includes('\u0000'), 'NUL bytes are not allowed.');

const timeoutMsSchema = z.number().int().min(1000).max(60000).default(15000);

const gamificationValueSchema = (max: number) => z.number().int().min(0).max(max);

// Paths are single-quote escaped by the checker as well; the pattern still
// forbids quotes, `$`, backticks and line breaks so a path can never become shell.
const absolutePathSchema = z
  .string()
  .regex(/^\/[^\u0000\r\n'"`$]{1,1023}$/, 'Use an absolute path without quotes or "$".');

const httpPathSchema = z.string().regex(/^\/[A-Za-z0-9._~/?=&%:+-]{0,511}$/, 'Use a URL path such as /health.');

const isValidRegex = (v: string): boolean => {
  try {
    new RegExp(v, 'm');
    return true;
  } catch {
    return false;
  }
};

const numericOpSchema = z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte']).default('eq');

const exitCodeExpect = z
  .object({ mode: z.literal('exitCode'), value: z.number().int().min(0).max(255) })
  .strict();

const contentExpect = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('exact'), value: z.string().max(4000) }).strict(),
  z.object({ mode: z.literal('contains'), value: z.string().min(1).max(4000) }).strict(),
  z
    .object({
      mode: z.literal('regex'),
      value: z.string().min(1).max(500).refine(isValidRegex, 'Invalid regular expression.'),
    })
    .strict(),
  z.object({ mode: z.literal('numeric'), value: z.number().finite(), op: numericOpSchema }).strict(),
]);

const statusExpect = z
  .object({
    mode: z.literal('numeric'),
    value: z.number().int().min(100).max(599),
    op: numericOpSchema,
  })
  .strict();

export const labStepCheckSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('command'),
      command: shellCommand(8000),
      expect: exitCodeExpect,
      timeoutMs: timeoutMsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('output'),
      command: shellCommand(8000),
      expect: contentExpect,
      timeoutMs: timeoutMsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('file'),
      path: absolutePathSchema,
      expect: z.union([
        exitCodeExpect.extend({ value: z.union([z.literal(0), z.literal(1)]) }),
        contentExpect,
      ]),
      timeoutMs: timeoutMsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('http'),
      path: httpPathSchema,
      port: z.number().int().min(1).max(65535).default(80),
      expect: statusExpect,
      timeoutMs: timeoutMsSchema,
    })
    .strict(),
]);

export const labHintSchema = z
  .object({ id: stepIdSchema, text: z.string().trim().min(1).max(2000) })
  .strict();

export const labStepAnswerSchema = z
  .object({
    accepted: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    normalize: z.enum(['none', 'trim', 'trim_lower', 'collapse_ws_lower']).default('trim_lower'),
  })
  .strict();

export const labStepSchema = z
  .object({
    id: stepIdSchema,
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((v) => !/[\r\n]/.test(v), 'Titles must be one line.'),
    instructions: z.string().trim().min(1).max(20000),
    kind: z.enum(['task', 'question']),
    setup: z.array(shellCommand(4000)).max(10).default([]),
    check: labStepCheckSchema.optional(),
    answer: labStepAnswerSchema.optional(),
    hints: z.array(labHintSchema).max(5).default([]),
    points: z.number().int().min(0).max(1000),
    hintCost: gamificationValueSchema(1000).default(CONTENT_DEFAULTS.labHintCost),
    /** What the learner works in while on this step; absent = `terminal`. */
    surface: z.enum(['terminal', 'gui', 'both']).optional(),
    /** Web service port of a `gui`/`both` step; absent = the lab-level `surface.servicePort`. */
    servicePort: z.number().int().min(1).max(65535).optional(),
    // Penalties default per kind (question 2 / 5, task 0): see the transform below.
    wrongPenalty: gamificationValueSchema(1000).optional(),
    guessPenalty: gamificationValueSchema(1000).optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    if (step.kind === 'task' && !step.check) {
      ctx.addIssue({ code: 'custom', path: ['check'], message: 'Task steps need a check.' });
    }
    if (step.kind === 'task' && step.answer) {
      ctx.addIssue({ code: 'custom', path: ['answer'], message: 'Task steps cannot have answers.' });
    }
    if (step.kind === 'question' && !step.answer) {
      ctx.addIssue({ code: 'custom', path: ['answer'], message: 'Question steps need accepted answers.' });
    }
    if (step.kind === 'question' && step.check) {
      ctx.addIssue({ code: 'custom', path: ['check'], message: 'Question steps cannot have a check.' });
    }
    const ids = step.hints.map((h) => h.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', path: ['hints'], message: 'Hint ids must be unique.' });
    }
  })
  .transform((step) => ({
    ...step,
    wrongPenalty: step.wrongPenalty ?? (step.kind === 'question' ? CONTENT_DEFAULTS.labWrongPenalty : 0),
    guessPenalty: step.guessPenalty ?? (step.kind === 'question' ? CONTENT_DEFAULTS.labGuessPenalty : 0),
  }));

export const labTaskSchema = z
  .object({
    id: stepIdSchema,
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((v) => !/[\r\n]/.test(v), 'Titles must be one line.'),
    instructions: z.string().trim().max(20000).default(''),
    steps: z.array(labStepSchema).min(1).max(MAX_STEPS_PER_TASK),
  })
  .strict();

/**
 * Which view of the lab environment opens first. Absent = terminal first. `service` opens the
 * web UI on `servicePort` (served from the same container) once it is listening, with the
 * terminal as the secondary "Shell" tab. Whether the port belongs to the lab's image is checked
 * as a lint warning on save (the validator itself is image agnostic).
 */
export const labSurfaceSchema = z
  .object({
    primary: z.enum(['terminal', 'service']).default('terminal'),
    servicePort: z.number().int().min(1).max(65535).optional(),
  })
  .strict()
  .superRefine((surface, ctx) => {
    if (surface.primary === 'service' && surface.servicePort === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['servicePort'],
        message: 'Choose the web service port that opens first.',
      });
    }
  });

export const labSpecV3Schema = z
  .object({
    version: z.literal(3),
    mode: z.enum(['guided', 'break_fix']),
    scenario: z
      .object({
        intro: z.string().trim().max(20000).default(''),
        setup: z.array(shellCommand(4000)).max(20).default([]),
        verifyBrokenFirst: z.boolean().default(false),
      })
      .strict(),
    completionBonus: z.number().int().min(0).max(10000).default(CONTENT_DEFAULTS.labCompletionBonus),
    surface: labSurfaceSchema.optional(),
    tasks: z.array(labTaskSchema).min(1).max(MAX_TASKS),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const taskIds = spec.tasks.map((task) => task.id);
    if (new Set(taskIds).size !== taskIds.length) {
      ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'Task ids must be unique.' });
    }
    const stepIds = spec.tasks.flatMap((task) => task.steps.map((step) => step.id));
    if (new Set(stepIds).size !== stepIds.length) {
      ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'Step ids must be unique across the lab.' });
    }
    if (stepIds.length > MAX_STEPS_PER_LAB) {
      ctx.addIssue({
        code: 'custom',
        path: ['tasks'],
        message: `A lab can have at most ${MAX_STEPS_PER_LAB} steps in total.`,
      });
    }
    spec.tasks.forEach((task, taskIndex) =>
      task.steps.forEach((step, stepIndex) => {
        const needsPort = step.surface === 'gui' || step.surface === 'both';
        if (needsPort && step.servicePort === undefined && spec.surface?.servicePort === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['tasks', taskIndex, 'steps', stepIndex, 'servicePort'],
            message: 'Web UI steps need a service port: set one on the step or on the lab environment view.',
          });
        }
      }),
    );
    if (spec.scenario.verifyBrokenFirst && spec.mode !== 'break_fix') {
      ctx.addIssue({
        code: 'custom',
        path: ['scenario', 'verifyBrokenFirst'],
        message: 'verifyBrokenFirst only applies to break_fix labs.',
      });
    }
  });

/** What an admin/seed may send (defaults not yet applied). */
export type LabSpecV3Input = z.input<typeof labSpecV3Schema>;
export type LabStepCheckInput = z.input<typeof labStepCheckSchema>;

/** Flattens zod issues to `{ path, message }` (path joined with "."). */
export function toLabSpecIssues(error: z.ZodError): LabSpecIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

/** Derives the flat step list (each step with its `taskId`) from the stored tasks. */
export function flattenSteps(spec: LabSpecV3): LabStepFlat[] {
  return spec.tasks.flatMap((task) => task.steps.map((step) => ({ ...step, taskId: task.id })));
}

/** Stored spec plus the derived flat `steps`. */
export function resolveLabSpec(spec: LabSpecV3): LabSpec {
  return { ...spec, steps: flattenSteps(spec) };
}

/** The stored shape (no derived `steps`) of a resolved spec, e.g. for the admin editor. */
export function toStoredSpec(spec: LabSpec): LabSpecV3 {
  return {
    version: spec.version,
    mode: spec.mode,
    scenario: spec.scenario,
    completionBonus: spec.completionBonus,
    ...(spec.surface ? { surface: spec.surface } : {}),
    tasks: spec.tasks,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Runtime reader for `pro_labs.flag_values`. Never throws.
 *
 * - null / undefined / `{}` -> `missing`
 * - object with `version === 3` -> validated: `v3` (defaults applied, flat `steps` derived) or `invalid`
 * - anything else (including pre-v3 specs) -> `invalid`
 *
 * A JSON string (double-encoded column value) is decoded once before reading.
 */
export function parseLabSpec(raw: unknown): ParsedLabSpec {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return { kind: 'invalid', issues: [{ path: '', message: 'Stored spec is not valid JSON.' }] };
    }
  }

  if (value === null || value === undefined) {
    return { kind: 'missing' };
  }
  if (!isPlainObject(value)) {
    return { kind: 'invalid', issues: [{ path: '', message: 'Stored spec must be an object.' }] };
  }
  if (Object.keys(value).length === 0) {
    return { kind: 'missing' };
  }
  if (value.version !== 3) {
    return {
      kind: 'invalid',
      issues: [{ path: 'version', message: 'Unsupported spec version; expected 3.' }],
    };
  }
  const result = labSpecV3Schema.safeParse(value);
  if (!result.success) {
    return { kind: 'invalid', issues: toLabSpecIssues(result.error) };
  }
  return { kind: 'v3', spec: resolveLabSpec(result.data) };
}

/**
 * The single readiness definition (contract §6.3): the stored spec is a valid
 * v3 spec AND an image is set AND that image is active. Used to activate a lab,
 * to attach it to a module item and to publish that item.
 */
export function isLabReady(input: {
  flagValues: unknown;
  imageId: number | null;
  imageIsActive: boolean | null;
}): boolean {
  return (
    input.imageId !== null &&
    input.imageIsActive === true &&
    parseLabSpec(input.flagValues).kind === 'v3'
  );
}

/**
 * Non-blocking authoring warnings returned by admin validate/save. The spec
 * is valid either way; these flag likely mistakes.
 */
export function lintLabSpec(spec: LabSpecV3, imagePorts?: ReadonlyArray<number>): string[] {
  const warnings: string[] = [];
  const servicePort = spec.surface?.servicePort;
  if (servicePort !== undefined && imagePorts && !imagePorts.includes(servicePort)) {
    warnings.push(`Environment view port ${servicePort} is not an exposed port of the lab image`);
  }
  const steps = flattenSteps(spec);
  for (const step of steps) {
    if (step.servicePort !== undefined && imagePorts && !imagePorts.includes(step.servicePort)) {
      warnings.push(`Step ${step.id} web UI port ${step.servicePort} is not an exposed port of the lab image`);
    }
    if (step.hints.length === 0) {
      warnings.push(`Step ${step.id} has no hints`);
    }
    if (step.setup.length > 0) {
      warnings.push(`Step ${step.id} setup runs on every stage of a new environment`);
    }
    if (step.kind === 'task' && (step.wrongPenalty > 0 || step.guessPenalty > 0)) {
      warnings.push(`Step ${step.id} has a wrong-answer or guess penalty but is a task step`);
    }
  }
  if (spec.scenario.verifyBrokenFirst && !steps.some((step) => step.kind === 'task')) {
    warnings.push('verifyBrokenFirst has no task checks to verify');
  }
  const totalPoints = steps.reduce((sum, step) => sum + step.points, 0);
  if (totalPoints === 0) {
    warnings.push('Total points is 0');
  }
  return warnings;
}
