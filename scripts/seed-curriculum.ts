/**
 * Curriculum seed: loads the content authored under `Labs/seed/` into the database
 * through the same services the admin GUI uses (identical validation).
 *
 * Usage:
 *   npm run db:seed:curriculum [-- --dry-run] [-- --force] [-- --skip-images] [-- --dir <path>] [-- --verbose]
 *
 *   --dry-run      Parse and validate every file, read the database, report what WOULD happen. No writes,
 *                  no engine or R2 calls.
 *   --force        Update rows that already exist in place (never deletes learner data; labs with live
 *                  instances and quizzes with attempts are skipped with a warning).
 *   --skip-images  Do not fail when the Labs engine is unreachable; labs whose image is unknown are
 *                  created inactive and without a lab item.
 *   --dir <path>   Seed directory (default: SEED_DIR env, else ../Labs/seed).
 *   --verbose      Print every lab lint warning and every "exists" line.
 *
 * Insert-only by default and idempotent. Order: validate everything (nothing is written when any file is
 * invalid) -> sync lab images and media rows -> track -> per course (course, modules, lesson/lab/quiz items,
 * decks, publish). Services own their transactions, so the unit of atomicity is each service call; a failed
 * course is reported and a re-run completes it.
 */
import dotenv from 'dotenv';
import { and, asc, eq } from 'drizzle-orm';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  db,
  difficultyLevels,
  disconnectDatabase,
  roles,
  trackContent,
  tracks,
  userRoles,
  users,
  vpnServers,
} from '../src/app/database';
import { ROLES } from '../src/shared/constants';
import { labImageRepository } from '../src/features/content/repositories/lab-image.repository';
import { contentResourceService } from '../src/features/content/services/content-resource.service';
import { labImageService } from '../src/features/content/services/lab-image.service';
import { curriculumRepository } from '../src/features/curriculum/repositories/curriculum.repository';
import {
  createCourseSchema,
  createModuleItemSchema,
  createModuleSchema,
  createQuestionSchema,
  updateCourseSchema,
} from '../src/features/curriculum/validators/curriculum.validator';
import { adminCurriculumService } from '../src/features/curriculum/services/AdminCurriculumService';
import { moduleItemService } from '../src/features/curriculum/services/ModuleItemService';
import { quizService } from '../src/features/curriculum/services/QuizService';
import { labsRepository } from '../src/features/labs/repositories/labs.repository';
import { adminLabService } from '../src/features/labs/services/AdminLabService';
import { createLabSchema, createTrackSchema } from '../src/features/labs/validators/labs.validator';
import { labSpecV3Schema, lintLabSpec } from '../src/features/labs/validators/lab-spec.validator';
import { mediaRepository } from '../src/features/media/repositories/media.repository';
import { mediaService } from '../src/features/media/services/media.service';

dotenv.config();

/* ── CLI ─────────────────────────────────────────────────────────────── */

interface Options {
  dryRun: boolean;
  force: boolean;
  skipImages: boolean;
  verbose: boolean;
  dir: string;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    dryRun: false,
    force: false,
    skipImages: false,
    verbose: false,
    dir: resolve(process.env.SEED_DIR ?? join(__dirname, '..', '..', 'Labs', 'seed')),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--skip-images') opts.skipImages = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--dir') {
      const value = argv[i + 1];
      if (!value) throw new Error('--dir needs a path.');
      opts.dir = resolve(value);
      i += 1;
    } else if (arg.startsWith('--dir=')) opts.dir = resolve(arg.slice('--dir='.length));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/* ── Report ──────────────────────────────────────────────────────────── */

const ENTITIES = ['track', 'course', 'module', 'lesson', 'lab', 'labItem', 'quiz', 'question', 'deck', 'publish'] as const;
type Entity = (typeof ENTITIES)[number];
type Outcome = 'created' | 'updated' | 'skipped' | 'warnings';

const stats = Object.fromEntries(
  ENTITIES.map((e) => [e, { created: 0, updated: 0, skipped: 0, warnings: 0 }]),
) as Record<Entity, Record<Outcome, number>>;
const errors: string[] = [];
const warningLines: string[] = [];
let verbose = false;

function count(entity: Entity, outcome: Outcome, n = 1): void {
  stats[entity][outcome] += n;
}
function warn(entity: Entity, message: string): void {
  count(entity, 'warnings');
  warningLines.push(`[${entity}] ${message}`);
}
function fail(where: string, message: string): void {
  errors.push(`${where}: ${message}`);
}
function note(message: string): void {
  console.log(message);
}
function exists(entity: Entity, what: string): void {
  count(entity, 'skipped');
  if (verbose) note(`  exists  ${entity}: ${what}`);
}

function zodIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/* ── Seed file model ─────────────────────────────────────────────────── */

const deckSchema = z.object({ key: z.string().min(1), title: z.string().min(1).max(255) }).nullable().optional();
const trackFileSchema = z.object({ slug: z.string(), name: z.string(), description: z.string().optional() });
const courseFileSchema = z.object({
  code: z.string().regex(/^C\d{2}$/),
  order: z.number().int().min(1),
  title: z.string(),
  description: z.string().optional().nullable(),
  difficulty: z.string(),
  estimatedHours: z.number(),
  isPremium: z.boolean().default(false),
  learningObjectives: z.array(z.string()).default([]),
  prerequisites: z.array(z.string()).default([]),
  deck: deckSchema,
  published: z.boolean().default(true),
});
const moduleFileSchema = z.object({
  order: z.number().int().min(1),
  title: z.string(),
  description: z.string().optional(),
  estimatedMinutes: z.number().optional(),
  deck: deckSchema,
  published: z.boolean().default(true),
});
const quizFileSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  passingScore: z.number().int().default(70),
  timeLimitMinutes: z.number().int().nullable().optional(),
  questions: z.array(z.record(z.unknown())).min(1),
});
const labFileSchema = z.object({
  slug: z.string(),
  title: z.string(),
  description: z.string().optional(),
  difficulty: z.string(),
  estimatedHours: z.number(),
  image: z.string(),
  cpuCores: z.number().optional(),
  ramMb: z.number().optional(),
  spec: z.unknown(),
});

type CourseFile = z.output<typeof courseFileSchema>;
type ModuleFile = z.output<typeof moduleFileSchema>;
type QuizFile = z.output<typeof quizFileSchema>;
type LabFile = z.output<typeof labFileSchema>;
type CreateQuestionInput = z.output<typeof createQuestionSchema>;

interface SeedModule {
  dir: string;
  file: ModuleFile;
  lesson: { title: string; content: string };
  quiz: QuizFile;
  questions: CreateQuestionInput[];
  lab: LabFile | null;
  walkthroughMd: string | null;
  labWarnings: number;
}
interface SeedCourse {
  dir: string;
  file: CourseFile;
  modules: SeedModule[];
}

/** Lab difficulty names used by the seed -> `difficulty_levels.name`. */
const LAB_DIFFICULTY_ALIASES: Record<string, string> = { Easy: 'Beginner', Medium: 'Intermediate', Hard: 'Advanced' };
const IMAGE_NAMES = ['base', 'python', 'build', 'cloud', 'docker', 'k8s', 'ansible', 'jenkins', 'monitoring', 'terraform'];

function readJson(path: string, where: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    fail(where, `cannot read JSON: ${(error as Error).message}`);
    return null;
  }
}

function parseWith<T extends z.ZodTypeAny>(schema: T, data: unknown, where: string): z.output<T> | null {
  if (data === null) return null;
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    fail(where, zodIssues(parsed.error));
    return null;
  }
  return parsed.data as z.output<T>;
}

function listDirs(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir)
    .filter((name) => pattern.test(name) && statSync(join(dir, name)).isDirectory())
    .sort();
}

/** Pure file validation (no database): every error is collected with its file path. */
function loadSeed(root: string): { track: z.output<typeof trackFileSchema> | null; courses: SeedCourse[] } {
  const trackPath = join(root, 'track.json');
  const track = existsSync(trackPath)
    ? parseWith(trackFileSchema, readJson(trackPath, trackPath), trackPath)
    : (fail(trackPath, 'missing'), null);

  if (track) {
    const trackCheck = createTrackSchema.safeParse({
      trackName: track.name,
      slug: track.slug,
      description: track.description,
      difficultyId: 1,
      isPremium: false,
    });
    if (!trackCheck.success) fail(trackPath, zodIssues(trackCheck.error));
  }

  const courses: SeedCourse[] = [];
  const seenCodes = new Set<string>();
  const seenOrders = new Set<number>();
  const labSlugs = new Map<string, string>();
  const labNames = new Map<string, string>();

  for (const courseDirName of listDirs(root, /^C\d{2}/)) {
    const courseDir = join(root, courseDirName);
    const coursePath = join(courseDir, 'course.json');
    if (!existsSync(coursePath)) {
      fail(coursePath, 'missing course.json');
      continue;
    }
    const file = parseWith(courseFileSchema, readJson(coursePath, coursePath), coursePath);
    if (!file) continue;
    if (!courseDirName.startsWith(file.code)) fail(coursePath, `folder ${courseDirName} does not match code ${file.code}`);
    if (seenCodes.has(file.code)) fail(coursePath, `duplicate course code ${file.code}`);
    if (seenOrders.has(file.order)) fail(coursePath, `duplicate course order ${file.order}`);
    seenCodes.add(file.code);
    seenOrders.add(file.order);

    const courseCheck = createCourseSchema.safeParse({
      title: file.title,
      slug: file.code,
      description: file.description ?? null,
      difficultyId: 1,
      estimatedHours: file.estimatedHours,
      isPremium: file.isPremium,
    });
    if (!courseCheck.success) fail(coursePath, zodIssues(courseCheck.error));
    const updateCheck = updateCourseSchema.safeParse({
      prerequisites: file.prerequisites,
      learningObjectives: file.learningObjectives,
    });
    if (!updateCheck.success) fail(coursePath, zodIssues(updateCheck.error));
    if (file.learningObjectives.length > 8) fail(coursePath, 'more than 8 learningObjectives');

    const course: SeedCourse = { dir: courseDir, file, modules: [] };
    const seenModuleOrders = new Set<number>();
    for (const moduleDirName of listDirs(courseDir, /^M\d{2}/)) {
      const dir = join(courseDir, moduleDirName);
      const mod = loadModule(dir, labSlugs, labNames);
      if (!mod) continue;
      if (seenModuleOrders.has(mod.file.order)) fail(join(dir, 'module.json'), `duplicate module order ${mod.file.order}`);
      seenModuleOrders.add(mod.file.order);
      course.modules.push(mod);
    }
    if (course.modules.length === 0) fail(courseDir, 'no module folders (M01-…) found');
    course.modules.sort((a, b) => a.file.order - b.file.order);
    courses.push(course);
  }
  if (courses.length === 0) fail(root, 'no course folders (Cxx-…) found');
  courses.sort((a, b) => a.file.order - b.file.order);
  return { track, courses };
}

function loadModule(dir: string, labSlugs: Map<string, string>, labNames: Map<string, string>): SeedModule | null {
  const before = errors.length;
  const modulePath = join(dir, 'module.json');
  const lessonPath = join(dir, 'lesson.md');
  const quizPath = join(dir, 'quiz.json');
  const labPath = join(dir, 'lab.json');
  const walkPath = join(dir, 'walkthrough.md');

  for (const required of [modulePath, lessonPath, quizPath]) {
    if (!existsSync(required)) fail(required, 'missing');
  }
  if (errors.length > before) return null;

  const file = parseWith(moduleFileSchema, readJson(modulePath, modulePath), modulePath);
  if (file) {
    const check = createModuleSchema.safeParse({
      title: file.title,
      description: file.description,
      estimatedMinutes: file.estimatedMinutes,
      moduleOrder: file.order,
    });
    if (!check.success) fail(modulePath, zodIssues(check.error));
  }

  const lessonRaw = readFileSync(lessonPath, 'utf8');
  const heading = /^#\s+(.+?)\s*\r?\n/.exec(lessonRaw);
  let lesson = { title: '', content: lessonRaw };
  if (!heading) fail(lessonPath, 'first line must be "# <Lesson title>"');
  else lesson = { title: heading[1], content: lessonRaw.slice(heading[0].length).replace(/^\s+/, '') };
  const lessonCheck = createModuleItemSchema.safeParse({
    kind: 'lesson',
    title: lesson.title,
    contentType: 'text',
    content: lesson.content,
  });
  if (heading && !lessonCheck.success) fail(lessonPath, zodIssues(lessonCheck.error));

  const quiz = parseWith(quizFileSchema, readJson(quizPath, quizPath), quizPath);
  const questions: CreateQuestionInput[] = [];
  if (quiz) {
    const quizCheck = createModuleItemSchema.safeParse({
      kind: 'quiz',
      title: quiz.title,
      description: quiz.description,
      passingScore: quiz.passingScore,
      timeLimitMinutes: quiz.timeLimitMinutes ?? null,
    });
    if (!quizCheck.success) fail(quizPath, zodIssues(quizCheck.error));
    quiz.questions.forEach((q, index) => {
      if (q.type === 'terminal') fail(quizPath, `question ${index + 1}: terminal questions are not allowed in seed quizzes`);
      const parsed = createQuestionSchema.safeParse({
        questionText: q.questionText,
        questionType: q.type,
        config: q.config ?? null,
        points: q.points,
        explanation: q.explanation ?? null,
        answers: q.answers,
      });
      if (parsed.success) questions.push(parsed.data);
      else fail(quizPath, `question ${index + 1}: ${zodIssues(parsed.error)}`);
    });
  }

  let lab: LabFile | null = null;
  let walkthroughMd: string | null = null;
  let labWarnings = 0;
  if (existsSync(labPath)) {
    lab = parseWith(labFileSchema, readJson(labPath, labPath), labPath);
    if (lab) {
      const spec = labSpecV3Schema.safeParse(lab.spec);
      if (!spec.success) fail(labPath, `spec: ${zodIssues(spec.error)}`);
      else labWarnings = lintLabSpec(spec.data).length;
      if (!IMAGE_NAMES.includes(lab.image)) fail(labPath, `unknown image "${lab.image}"`);
      if (!(lab.difficulty in LAB_DIFFICULTY_ALIASES) && !Object.values(LAB_DIFFICULTY_ALIASES).includes(lab.difficulty)) {
        fail(labPath, `unknown difficulty "${lab.difficulty}"`);
      }
      if (existsSync(walkPath)) walkthroughMd = readFileSync(walkPath, 'utf8');
      if (!Number.isInteger(lab.estimatedHours)) {
        const rounded = Math.ceil(lab.estimatedHours);
        warn('lab', `${labPath}: estimatedHours ${lab.estimatedHours} is fractional; the column is an integer, rounded up to ${rounded}`);
        lab.estimatedHours = rounded;
      }
      const labCheck = createLabSchema.safeParse({
        labName: lab.title,
        slug: lab.slug,
        description: lab.description ?? null,
        difficultyId: 1,
        estimatedHours: lab.estimatedHours,
        imageId: 1,
        cpuCores: lab.cpuCores,
        ramMb: lab.ramMb,
        walkthroughMd,
        spec: lab.spec,
      });
      if (!labCheck.success) fail(labPath, zodIssues(labCheck.error));
      const slugOwner = labSlugs.get(lab.slug);
      if (slugOwner) fail(labPath, `lab slug "${lab.slug}" also used by ${slugOwner}`);
      labSlugs.set(lab.slug, labPath);
      const nameOwner = labNames.get(lab.title.toLowerCase());
      if (nameOwner) fail(labPath, `lab title "${lab.title}" also used by ${nameOwner}`);
      labNames.set(lab.title.toLowerCase(), labPath);
    }
  } else if (existsSync(walkPath)) {
    fail(walkPath, 'walkthrough.md without lab.json');
  }

  if (errors.length > before || !file || !quiz) return null;
  return { dir, file, lesson, quiz, questions, lab, walkthroughMd, labWarnings };
}

/* ── Database helpers ────────────────────────────────────────────────── */

interface Actor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

async function findSeedActor(): Promise<Actor> {
  const [row] = await db
    .select({ userId: users.userId })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.userId))
    .innerJoin(roles, eq(roles.roleId, userRoles.roleId))
    .where(eq(roles.roleName, ROLES.PLATFORM_ADMIN))
    .orderBy(asc(users.userId))
    .limit(1);
  if (!row) {
    throw new Error(`No user with the ${ROLES.PLATFORM_ADMIN} role exists. Create a super admin (npm run db:seed) first.`);
  }
  return { userId: row.userId, ipAddress: null, userAgent: 'seed-curriculum' };
}

async function difficultyId(name: string, cache: Map<string, number>): Promise<number | null> {
  const wanted = LAB_DIFFICULTY_ALIASES[name] ?? name;
  const hit = cache.get(wanted);
  if (hit !== undefined) return hit;
  const [row] = await db.select({ id: difficultyLevels.difficultyId }).from(difficultyLevels).where(eq(difficultyLevels.name, wanted)).limit(1);
  if (!row) return null;
  cache.set(wanted, row.id);
  return row.id;
}


/* ── Writers ─────────────────────────────────────────────────────────── */

/** `null` id = the parent only exists in a dry run, so children are counted as created without queries. */
type Id = number | null;

interface Ctx {
  opts: Options;
  actor: Actor;
  difficulties: Map<string, number>;
}

function isConflict(error: unknown): boolean {
  return (error as { statusCode?: number; status?: number }).statusCode === 409 || (error as { status?: number }).status === 409;
}

async function attachDeck(
  ctx: Ctx,
  ownerType: 'course' | 'module',
  ownerId: Id,
  deck: { key: string; title: string } | null | undefined,
  label: string,
): Promise<void> {
  if (!deck) return;
  const file = await mediaRepository.findByKey(deck.key);
  if (!file) {
    if (ctx.opts.dryRun) {
      // The media sync has not run, so unknown keys are expected; assume the sync will register them.
      count('deck', 'created');
      return;
    }
    return warn('deck', `${label}: R2 key not in the files table after media sync, deck skipped: ${deck.key}`);
  }
  if (ownerId === null) {
    count('deck', 'created');
    return;
  }
  const current = (await contentResourceService.listForOwner(ownerType, ownerId)).find((r) => r.role === 'deck');
  if (current) {
    if (!ctx.opts.force || current.file.fileId === file.fileId) return exists('deck', `${label} -> ${deck.key}`);
    if (!ctx.opts.dryRun) {
      await contentResourceService.remove(current.resourceId);
      await contentResourceService.attach(ownerType, ownerId, { fileId: file.fileId, role: 'deck', title: deck.title });
    }
    return count('deck', 'updated');
  }
  if (!ctx.opts.dryRun) {
    await contentResourceService.attach(ownerType, ownerId, { fileId: file.fileId, role: 'deck', title: deck.title });
  }
  count('deck', 'created');
}

async function ensureLab(ctx: Ctx, mod: SeedModule, isPremium: boolean, label: string): Promise<{ labId: Id; usable: boolean }> {
  const lab = mod.lab;
  if (!lab) return { labId: null, usable: false };
  const image = await labImageRepository.findByName(lab.image);
  const diff = await difficultyId(lab.difficulty, ctx.difficulties);
  if (diff === null) {
    fail(label, `difficulty "${lab.difficulty}" not found in difficulty_levels`);
    return { labId: null, usable: false };
  }
  const imageId = image?.imageId ?? null;
  // A dry run does not sync images, so a missing image is assumed to appear with the engine sync.
  const imageUsable = image ? image.isActive === true : ctx.opts.dryRun;
  if (!image && ctx.opts.dryRun) {
    /* reported once in main() */
  } else if (!image) warn('lab', `${lab.slug}: image "${lab.image}" is not registered; the lab stays inactive`);
  else if (!imageUsable) warn('lab', `${lab.slug}: image "${lab.image}" is inactive; the lab stays inactive`);

  const existing = await labsRepository.findLabBySlugAnyStatus(lab.slug);
  let labId: Id;
  let touched = false;

  if (existing) {
    labId = existing.labId;
    if (!ctx.opts.force) {
      exists('lab', lab.slug);
    } else {
      const usage = await labsRepository.countLabUsage(existing.labId);
      if (usage.activeInstances > 0) {
        warn('lab', `${lab.slug}: ${usage.activeInstances} live instance(s); update skipped`);
        count('lab', 'skipped');
      } else {
        if (!ctx.opts.dryRun) {
          await adminLabService.updateLab(
            ctx.actor,
            existing.labId,
            {
              labName: lab.title,
              description: lab.description ?? null,
              difficultyId: diff,
              isPremium,
              estimatedHours: lab.estimatedHours,
              imageId,
              cpuCores: lab.cpuCores ?? null,
              ramMb: lab.ramMb ?? null,
              walkthroughMd: mod.walkthroughMd,
              spec: lab.spec,
            },
            true,
          );
        }
        count('lab', 'updated');
        touched = true;
      }
    }
  } else {
    touched = true;
    count('lab', 'created');
    if (ctx.opts.dryRun) return { labId: null, usable: imageUsable };
    labId = (
      await adminLabService.createLab(ctx.actor, {
        labName: lab.title,
        slug: lab.slug,
        description: lab.description ?? null,
        difficultyId: diff,
        categoryId: null,
        labType: 'pro_lab',
        isPremium,
        estimatedHours: lab.estimatedHours,
        networkDiagramUrl: null,
        imageId,
        cpuCores: lab.cpuCores ?? null,
        ramMb: lab.ramMb ?? null,
        walkthroughMd: mod.walkthroughMd,
        sherlockConfig: null,
        spec: lab.spec,
      })
    ).labId;
  }

  if (labId === null || ctx.opts.dryRun) return { labId, usable: imageUsable };
  const detail = await adminLabService.getLab(labId);
  if (detail.ready && !detail.isActive && touched) {
    await adminLabService.setActive(ctx.actor, labId, true);
    return { labId, usable: true };
  }
  if (!detail.ready && touched) warn('lab', `${lab.slug}: not ready (spec or image); left inactive`);
  return { labId, usable: detail.ready };
}

async function writeQuestions(ctx: Ctx, quizId: Id, mod: SeedModule): Promise<number> {
  if (quizId === null) {
    count('question', 'created', mod.questions.length);
    return mod.questions.length;
  }
  for (const q of mod.questions) {
    if (!ctx.opts.dryRun) {
      await quizService.createQuestion(ctx.actor, quizId, {
        questionText: q.questionText,
        questionType: q.questionType,
        config: q.config,
        points: q.points,
        explanation: q.explanation ?? null,
        answers: q.answers.map((a) => ({ answerText: a.answerText, isCorrect: a.isCorrect, answerOrder: a.answerOrder })),
      });
    }
    count('question', 'created');
  }
  return mod.questions.length;
}

async function processModule(
  ctx: Ctx,
  courseId: Id,
  existingModules: Awaited<ReturnType<typeof curriculumRepository.listModules>>,
  course: SeedCourse,
  mod: SeedModule,
): Promise<void> {
  const { opts, actor } = ctx;
  const f = mod.file;
  const label = `${course.file.code}/M${String(f.order).padStart(2, '0')}`;
  const found = existingModules.find((m) => m.moduleOrder === f.order);

  let moduleId: Id;
  let moduleNew = false;
  let modulePublished = false;
  if (found) {
    moduleId = found.moduleId;
    modulePublished = found.isPublished;
    if (opts.force) {
      if (!opts.dryRun) {
        await adminCurriculumService.updateModule(actor, found.moduleId, {
          title: f.title,
          description: f.description ?? null,
          ...(f.estimatedMinutes !== undefined ? { estimatedMinutes: f.estimatedMinutes } : {}),
        });
      }
      count('module', 'updated');
    } else exists('module', `${label} ${f.title}`);
  } else {
    moduleNew = true;
    count('module', 'created');
    moduleId = null;
    if (!opts.dryRun && courseId !== null) {
      moduleId = (
        await adminCurriculumService.createModule(actor, courseId, {
          title: f.title,
          description: f.description,
          estimatedMinutes: f.estimatedMinutes,
          moduleOrder: f.order,
        })
      ).moduleId;
    }
  }

  const items = moduleId === null ? [] : await curriculumRepository.listItemsByModule(moduleId);
  const toPublish: number[] = [];

  /* lesson */
  const lessonItem = items.find((i) => i.kind === 'lesson');
  if (lessonItem) {
    if (opts.force) {
      if (!opts.dryRun) {
        await adminCurriculumService.updateLesson(actor, lessonItem.itemId, {
          title: mod.lesson.title,
          content: mod.lesson.content,
        });
      }
      count('lesson', 'updated');
    } else exists('lesson', label);
  } else {
    count('lesson', 'created');
    if (moduleId !== null) {
      const created = await moduleItemService.createItem(
        actor,
        moduleId,
        createModuleItemSchema.parse({ kind: 'lesson', title: mod.lesson.title, contentType: 'text', content: mod.lesson.content }),
      );
      toPublish.push(created.itemId);
    }
  }

  /* lab + lab item */
  if (mod.lab) {
    const { labId, usable } = await ensureLab(ctx, mod, course.file.isPremium, `${label}/lab.json`);
    const labItem = items.find((i) => i.kind === 'lab');
    if (labItem) exists('labItem', label);
    else if (!usable) warn('labItem', `${label}: lab item not created (lab "${mod.lab.slug}" is not ready)`);
    else {
      count('labItem', 'created');
      if (moduleId !== null && labId !== null && !opts.dryRun) {
        const created = await moduleItemService.createItem(actor, moduleId, createModuleItemSchema.parse({ kind: 'lab', labId }));
        toPublish.push(created.itemId);
      }
    }
  }

  /* quiz */
  const quizItem = items.find((i) => i.kind === 'quiz');
  let quizId: Id = quizItem?.quizId ?? null;
  let quizQuestions = 0;
  if (quizItem && quizItem.quizId !== null) {
    quizQuestions = await curriculumRepository.countQuestionsByQuiz(quizItem.quizId);
    if (opts.force) {
      if (await curriculumRepository.hasQuizLearnerData(quizItem.quizId)) {
        warn('quiz', `${label}: quiz has attempts; update skipped`);
        count('quiz', 'skipped');
      } else {
        if (!opts.dryRun) {
          await quizService.updateQuiz(actor, quizItem.quizId, {
            title: mod.quiz.title,
            description: mod.quiz.description ?? null,
            passingScore: mod.quiz.passingScore,
            timeLimitMinutes: mod.quiz.timeLimitMinutes ?? null,
          });
          for (const q of await curriculumRepository.listQuestionsByQuiz(quizItem.quizId, true)) {
            await quizService.deleteQuestion(actor, q.questionId);
          }
        }
        count('quiz', 'updated');
        quizQuestions = await writeQuestions(ctx, quizItem.quizId, mod);
      }
    } else if (quizQuestions === 0) {
      quizQuestions = await writeQuestions(ctx, quizItem.quizId, mod);
      count('quiz', 'updated');
    } else exists('quiz', label);
  } else {
    count('quiz', 'created');
    if (moduleId !== null) {
      const created = await moduleItemService.createItem(
        actor,
        moduleId,
        createModuleItemSchema.parse({
          kind: 'quiz',
          title: mod.quiz.title,
          description: mod.quiz.description,
          passingScore: mod.quiz.passingScore,
          timeLimitMinutes: mod.quiz.timeLimitMinutes ?? null,
        }),
      );
      quizId = created.quiz?.quizId ?? null;
      toPublish.push(created.itemId);
    }
    quizQuestions = await writeQuestions(ctx, moduleId === null ? null : quizId, mod);
  }

  /* deck */
  await attachDeck(ctx, 'module', moduleId, f.deck, `${label} module deck`);

  /* publish */
  if (opts.dryRun) {
    if ((moduleNew || opts.force) && f.published) count('publish', 'created');
    return;
  }
  if (moduleId === null) return;
  if ((moduleNew || opts.force) && f.published && !modulePublished) {
    await adminCurriculumService.publishModule(actor, moduleId);
    count('publish', 'created');
  }
  for (const itemId of toPublish) {
    try {
      await moduleItemService.publishItem(actor, itemId, true);
      count('publish', 'created');
    } catch (error) {
      if (!isConflict(error)) throw error;
      warn('publish', `${label}: item ${itemId} left as draft: ${(error as Error).message}`);
    }
  }
  if (quizQuestions === 0) warn('quiz', `${label}: quiz has no questions`);
}

async function processCourse(ctx: Ctx, trackId: Id, course: SeedCourse): Promise<void> {
  const { opts, actor } = ctx;
  const f = course.file;
  const diff = await difficultyId(f.difficulty, ctx.difficulties);
  if (diff === null) return fail(join(course.dir, 'course.json'), `difficulty "${f.difficulty}" not found`);

  const found = await curriculumRepository.findCourseBySlug(f.code);
  let courseId: Id;
  let courseNew = false;
  if (found) {
    courseId = found.courseId;
    if (opts.force) {
      if (!opts.dryRun) {
        await adminCurriculumService.updateCourse(actor, found.courseId, {
          title: f.title,
          description: f.description ?? null,
          difficultyId: diff,
          estimatedHours: f.estimatedHours,
          isPremium: f.isPremium,
          prerequisites: f.prerequisites,
          learningObjectives: f.learningObjectives,
        });
      }
      count('course', 'updated');
    } else exists('course', `${f.code} ${f.title}`);
  } else {
    courseNew = true;
    count('course', 'created');
    courseId = null;
    if (!opts.dryRun) {
      const created = await adminCurriculumService.createCourse(actor, {
        title: f.title,
        slug: f.code,
        description: f.description ?? null,
        difficultyId: diff,
        estimatedHours: f.estimatedHours,
        isPremium: f.isPremium,
      });
      courseId = created.courseId;
      await adminCurriculumService.updateCourse(actor, courseId, {
        prerequisites: f.prerequisites,
        learningObjectives: f.learningObjectives,
      });
    }
  }

  if (trackId !== null && courseId !== null) {
    const [linked] = await db
      .select({ id: trackContent.contentId })
      .from(trackContent)
      .where(and(eq(trackContent.trackId, trackId), eq(trackContent.contentType, 'course'), eq(trackContent.contentId, courseId)))
      .limit(1);
    if (!linked) {
      if (!opts.dryRun) await adminLabService.attachTrackContent(actor, trackId, { courseId, required: true });
      if (verbose) note(`  linked  ${f.code} to track`);
    }
  }

  await attachDeck(ctx, 'course', courseId, f.deck, `${f.code} course deck`);

  const existingModules = courseId === null ? [] : await curriculumRepository.listModules(courseId, {});
  for (const mod of course.modules) {
    try {
      await processModule(ctx, courseId, existingModules, course, mod);
    } catch (error) {
      fail(mod.dir, (error as Error).message);
    }
  }

  if ((courseNew || opts.force) && f.published) {
    if (opts.dryRun) return count('publish', 'created');
    if (courseId !== null && !found?.isPublished) {
      try {
        await adminCurriculumService.updateCourse(actor, courseId, { isPublished: true });
        count('publish', 'created');
      } catch (error) {
        warn('publish', `${f.code}: course left as draft: ${(error as Error).message}`);
      }
    }
  }
}

/* ── Main ────────────────────────────────────────────────────────────── */

function printSummary(opts: Options): void {
  note('');
  note(`Summary${opts.dryRun ? ' (DRY RUN: nothing was written)' : ''}`);
  note('entity'.padEnd(10) + 'created'.padStart(9) + 'updated'.padStart(9) + 'skipped'.padStart(9) + 'warnings'.padStart(10));
  for (const entity of ENTITIES) {
    const s = stats[entity];
    note(entity.padEnd(10) + String(s.created).padStart(9) + String(s.updated).padStart(9) + String(s.skipped).padStart(9) + String(s.warnings).padStart(10));
  }
  if (warningLines.length > 0) {
    note('');
    note(`Warnings (${warningLines.length}):`);
    for (const line of warningLines) note(`  ${line}`);
  }
  if (errors.length > 0) {
    note('');
    note(`Errors (${errors.length}):`);
    for (const line of errors) note(`  ${line}`);
  }
}

/** Lab provisioning assigns every instance a VPN server: keep one online server per region. Inserts missing rows only. */
const VPN_POOL = [
  { serverName: 'dm-vpn-us-east-1', serverLocation: 'Virginia, US', region: 'US', ipAddress: '10.10.1.1' },
  { serverName: 'dm-vpn-eu-central-1', serverLocation: 'Frankfurt, EU', region: 'EU', ipAddress: '10.10.2.1' },
  { serverName: 'dm-vpn-ap-south-1', serverLocation: 'Singapore, ASIA', region: 'ASIA', ipAddress: '10.10.3.1' },
] as const;

async function ensureVpnPool(dryRun: boolean): Promise<number> {
  let created = 0;
  for (const server of VPN_POOL) {
    const [existing] = await db.select({ vpnId: vpnServers.vpnId }).from(vpnServers).where(eq(vpnServers.serverName, server.serverName)).limit(1);
    if (existing) continue;
    created += 1;
    if (!dryRun) {
      await db.insert(vpnServers).values({ ...server, port: 443, maxUsers: 500, currentUsers: 0, isActive: true, isMaintenance: false, status: 'online' });
    }
  }
  return created;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  verbose = opts.verbose;
  note(`Seed directory: ${opts.dir}${opts.dryRun ? ' (dry run)' : ''}${opts.force ? ' (force)' : ''}`);
  if (!existsSync(opts.dir)) throw new Error(`Seed directory not found: ${opts.dir}`);

  /* 1. Validate every file; nothing is written when anything is invalid. */
  const { track, courses } = loadSeed(opts.dir);
  const moduleCount = courses.reduce((n, c) => n + c.modules.length, 0);
  const labCount = courses.reduce((n, c) => n + c.modules.filter((m) => m.lab).length, 0);
  const lintTotal = courses.reduce((n, c) => n + c.modules.reduce((m, mod) => m + mod.labWarnings, 0), 0);
  note(`Parsed ${courses.length} courses, ${moduleCount} modules, ${labCount} labs (${lintTotal} lab lint hints)`);
  if (errors.length > 0) {
    printSummary(opts);
    throw new Error(`${errors.length} validation error(s); nothing was written.`);
  }
  if (!track) throw new Error('track.json missing.');

  /* 2. Database prerequisites (reads). */
  const actor = await findSeedActor();
  const ctx: Ctx = { opts, actor, difficulties: new Map() };

  for (const course of courses) {
    if ((await difficultyId(course.file.difficulty, ctx.difficulties)) === null) {
      fail(join(course.dir, 'course.json'), `difficulty "${course.file.difficulty}" not found in difficulty_levels`);
    }
    for (const mod of course.modules) {
      if (mod.lab && (await difficultyId(mod.lab.difficulty, ctx.difficulties)) === null) {
        fail(join(mod.dir, 'lab.json'), `difficulty "${mod.lab.difficulty}" not found in difficulty_levels`);
      }
    }
  }
  const allLabs = await labsRepository.listLabs(true);
  const labNameToSlug = new Map(allLabs.map((l) => [l.labName.toLowerCase(), l.slug]));
  for (const course of courses) {
    for (const mod of course.modules) {
      const owner = mod.lab ? labNameToSlug.get(mod.lab.title.toLowerCase()) : undefined;
      if (mod.lab && owner && owner !== mod.lab.slug) {
        fail(join(mod.dir, 'lab.json'), `lab title "${mod.lab.title}" already used by lab "${owner}" in the database`);
      }
    }
  }
  /* 3. Lab images and media rows (writes, skipped in a dry run). */
  if (!opts.dryRun) {
    try {
      const result = await labImageService.sync();
      note(`Lab images synced: ${result.total} on engine, ${result.created} created, ${result.updated} updated, ${result.deactivated} deactivated`);
    } catch (error) {
      const message = `Labs engine unreachable or image sync failed: ${(error as Error).message}`;
      if (opts.skipImages) warn('lab', `${message} (continuing because of --skip-images)`);
      else fail('lab images', `${message}. Start the Labs engine or pass --skip-images.`);
    }
    try {
      const result = await mediaService.sync({ userId: actor.userId }, { prefix: 'Slides/' });
      note(`Media synced (Slides/): ${result.scanned} objects, ${result.created} created, ${result.updated} updated`);
    } catch (error) {
      warn('deck', `media sync failed (R2 not configured or unreachable): ${(error as Error).message}`);
    }
  }
  const vpnCreated = await ensureVpnPool(opts.dryRun);
  if (vpnCreated > 0) note(`VPN pool: ${vpnCreated} server(s) ${opts.dryRun ? 'would be ' : ''}created`);
  const neededImages = new Set(courses.flatMap((c) => c.modules.flatMap((m) => (m.lab ? [m.lab.image] : []))));
  for (const name of neededImages) {
    const image = await labImageRepository.findByName(name);
    if (!image && !opts.dryRun && !opts.skipImages) fail('lab images', `image "${name}" is not registered after sync (not built on the engine?)`);
    else if (!image && opts.dryRun) warn('lab', `image "${name}" is not in lab_images yet (a real run syncs it from the engine first)`);
  }
  if (errors.length > 0) {
    printSummary(opts);
    throw new Error(`${errors.length} error(s); no curriculum rows were written.`);
  }

  /* 4. Track. */
  let trackId: Id = null;
  const [bySlug] = await db.select({ trackId: tracks.trackId, slug: tracks.slug }).from(tracks).where(eq(tracks.slug, track.slug)).limit(1);
  // The platform supports a single track: a track under another slug is reused (renamed only with --force).
  const [anyTrack] = bySlug ? [bySlug] : await db.select({ trackId: tracks.trackId, slug: tracks.slug }).from(tracks).limit(1);
  const existingTrack = bySlug ?? anyTrack;
  if (existingTrack) {
    trackId = existingTrack.trackId;
    if (existingTrack.slug !== track.slug) {
      warn('track', `database track "${existingTrack.slug}" differs from seed slug "${track.slug}"; courses are linked to the existing track${opts.force ? ' and it is renamed (--force)' : ''}`);
    }
    if (opts.force) {
      if (!opts.dryRun) await adminLabService.updateTrack(actor, trackId, { trackName: track.name, slug: track.slug, description: track.description });
      count('track', 'updated');
    } else exists('track', track.slug);
  } else {
    count('track', 'created');
    if (!opts.dryRun) {
      const diff = (await difficultyId(courses[0].file.difficulty, ctx.difficulties)) as number;
      trackId = (
        await adminLabService.createTrack(actor, {
          trackName: track.name,
          slug: track.slug,
          description: track.description,
          difficultyId: diff,
          isPremium: false,
        })
      ).trackId;
    }
  }

  /* 5. Courses in order. */
  for (const course of courses) {
    note(`${course.file.code} ${course.file.title}`);
    try {
      await processCourse(ctx, trackId, course);
    } catch (error) {
      fail(course.dir, (error as Error).message);
    }
  }

  printSummary(opts);
  if (errors.length > 0) throw new Error(`${errors.length} error(s) while writing; re-run to complete (the seed is idempotent).`);
}

main()
  .then(async () => {
    await disconnectDatabase();
    process.exit(0);
  })
  .catch(async (error: unknown) => {
    console.error(`\nseed-curriculum failed: ${(error as Error).message}`);
    try {
      await disconnectDatabase();
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
