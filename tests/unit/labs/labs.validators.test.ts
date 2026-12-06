import { describe, expect, it } from 'vitest';
import {
  aiMentorMessageSchema,
  aiMentorQuerySchema,
  checkStepBodySchema,
  confirmQuerySchema,
  createLabSchema,
  createTrackSchema,
  provisionLabSchema,
  sherlockSubmitSchema,
  emptyBodySchema,
  hintIndexParamSchema,
  hintRevealParamSchema,
  instanceStepParamSchema,
  saveLabSpecSchema,
  stepIdParamSchema,
  testRunSchema,
  validateLabSpecSchema,
  trackContentAttachSchema,
  trackContentPatchSchema,
  trackContentReorderSchema,
  updateLabSchema,
  updateTrackSchema,
} from '../../../src/features/labs/validators/labs.validator';

describe('validators (AC-09 + §07 shapes)', () => {
  describe('provisionLabSchema', () => {
    it('accepts a region and strips extras', () => {
      const out = provisionLabSchema.parse({ region: 'EU', extra: true });
      expect(out).toEqual({ region: 'EU' });
    });

    it('rejects an unknown region', () => {
      expect(() => provisionLabSchema.parse({ region: 'MARS' })).toThrow();
    });
  });

  describe('sherlockSubmitSchema', () => {
    it('requires non-empty answers', () => {
      expect(() => sherlockSubmitSchema.parse({ answers: [] })).toThrow();
      expect(() => sherlockSubmitSchema.parse({ answers: [{ questionId: 'q1', answer: '' }] })).toThrow();
      expect(
        sherlockSubmitSchema.parse({ answers: [{ questionId: 'q1', answer: '8080' }] }).answers,
      ).toHaveLength(1);
    });
  });

  describe('aiMentorMessageSchema', () => {
    it('enforces the 1..2000 char message bound', () => {
      expect(() => aiMentorMessageSchema.parse({ message: '', lessonId: 1 })).toThrow();
      expect(() => aiMentorMessageSchema.parse({ message: 'x'.repeat(2001), lessonId: 1 })).toThrow();
      expect(aiMentorMessageSchema.parse({ message: 'hi', lessonId: 1, labId: 2 }).labId).toBe(2);
    });
  });

  describe('createLabSchema', () => {
    it('needs no slug (generated) and defaults labType to pro_lab', () => {
      const out = createLabSchema.parse({ labName: 'Docker Basics', difficultyId: 1, imageId: 2 });
      expect(out.slug).toBeUndefined();
      expect(out.labType).toBe('pro_lab');
    });

    it('requires sherlockConfig for sherlock labs', () => {
      expect(() =>
        createLabSchema.parse({
          labName: 'Forensics',
          slug: 'forensics',
          difficultyId: 1,
          labType: 'sherlock',
        }),
      ).toThrow();
    });

    it('accepts a full pro_lab payload and defaults optional fields', () => {
      const out = createLabSchema.parse({
        labName: 'Docker Deep Dive',
        slug: 'docker-deep-dive',
        difficultyId: 1,
        labType: 'pro_lab',
        imageId: 3,
        cpuCores: 2,
        ramMb: 2048,
      });
      expect(out.isPremium).toBe(false);
      expect(out.estimatedHours).toBe(0);
      expect(out).toMatchObject({ imageId: 3, cpuCores: 2, ramMb: 2048 });
      expect(() => createLabSchema.parse({ labName: 'Docker', difficultyId: 1, cpuCores: 9 })).toThrow();
      expect(() => createLabSchema.parse({ labName: 'Docker', difficultyId: 1, ramMb: 100 })).toThrow();
    });

    it('rejects an invalid slug', () => {
      expect(() =>
        createLabSchema.parse({
          labName: 'Docker',
          slug: 'Bad Slug!',
          difficultyId: 1,
          labType: 'vip_lab',
        }),
      ).toThrow();
    });
  });

  describe('lab slugs (C1)', () => {
    it('accepts lowercase kebab slugs, including seed slugs', () => {
      expect(updateLabSchema.parse({ slug: 'c01-m03-git-basics' }).slug).toBe('c01-m03-git-basics');
      expect(updateLabSchema.parse({ slug: 'forensics-101' }).slug).toBe('forensics-101');
    });

    it('rejects mixed or malformed slugs', () => {
      expect(() => updateLabSchema.parse({ slug: 'Docker-Lab' })).toThrow();
      expect(() => updateLabSchema.parse({ slug: 'C01M03L01' })).toThrow();
      expect(() => updateLabSchema.parse({ slug: 'a--b' })).toThrow();
    });
  });

  describe('aiMentorMessageSchema general mode (C4/C5)', () => {
    it('accepts neither id and rejects whitespace-only or unknown keys', () => {
      expect(aiMentorMessageSchema.parse({ message: ' hi ' })).toEqual({ message: 'hi' });
      expect(() => aiMentorMessageSchema.parse({ message: '   ' })).toThrow();
      expect(() => aiMentorMessageSchema.parse({ message: 'hi', courseId: 1 })).toThrow();
    });
  });

  describe('track schemas (D29, C6.2)', () => {
    const base = { trackName: 'Containerization', slug: 'containerization', difficultyId: 2 };

    it('requires difficultyId on create', () => {
      expect(() => createTrackSchema.parse({ trackName: base.trackName, slug: base.slug })).toThrow();
      expect(createTrackSchema.parse(base)).toMatchObject({ difficultyId: 2, isPremium: false });
    });

    it('rejects content and totalLabs (courses attach through the content routes)', () => {
      expect(() =>
        createTrackSchema.parse({ ...base, content: [{ contentType: 'course', contentId: 20, displayOrder: 1 }] }),
      ).toThrow();
      expect(() => createTrackSchema.parse({ ...base, totalLabs: 5 })).toThrow();
      expect(() =>
        updateTrackSchema.parse({ content: [{ contentType: 'course', contentId: 2, displayOrder: 1 }] }),
      ).toThrow();
    });

    it('does not allow clearing difficultyId on update', () => {
      expect(() => updateTrackSchema.parse({ difficultyId: null })).toThrow();
      expect(updateTrackSchema.parse({ difficultyId: 3 }).difficultyId).toBe(3);
    });

    it('validates content attach, patch and reorder bodies', () => {
      expect(trackContentAttachSchema.parse({ courseId: 4 })).toEqual({ courseId: 4, required: true });
      expect(() => trackContentAttachSchema.parse({ courseId: 4, contentType: 'lab' })).toThrow();
      expect(() => trackContentPatchSchema.parse({})).toThrow();
      expect(() => trackContentReorderSchema.parse({ courseIds: [1, 1] })).toThrow();
      expect(trackContentReorderSchema.parse({ courseIds: [2, 1] }).courseIds).toEqual([2, 1]);
    });
  });

  describe('step and hint params', () => {
    it('accepts lowercase step ids and rejects uppercase, spaces and overlong ids', () => {
      expect(stepIdParamSchema.parse({ stepId: 'install-nginx_1' }).stepId).toBe('install-nginx_1');
      for (const bad of ['Install', 'a b', '-lead', '', 'x'.repeat(65)]) {
        expect(() => stepIdParamSchema.parse({ stepId: bad })).toThrow();
      }
    });

    it('limits the hint index to 0..4 and coerces numeric strings', () => {
      expect(hintIndexParamSchema.parse({ hintIndex: '0' }).hintIndex).toBe(0);
      expect(hintIndexParamSchema.parse({ hintIndex: '4' }).hintIndex).toBe(4);
      for (const bad of ['5', '-1', '1.5', 'x']) {
        expect(() => hintIndexParamSchema.parse({ hintIndex: bad })).toThrow();
      }
    });

    it('merges instance, lab and step params for the learner routes', () => {
      expect(instanceStepParamSchema.parse({ instanceId: '4', stepId: 's1', extra: 1 })).toEqual({ instanceId: 4, stepId: 's1' });
      expect(hintRevealParamSchema.parse({ labId: '2', stepId: 's1', hintIndex: '1' })).toEqual({ labId: 2, stepId: 's1', hintIndex: 1 });
      expect(() => instanceStepParamSchema.parse({ instanceId: '0', stepId: 's1' })).toThrow();
    });
  });

  describe('check and empty bodies (strict)', () => {
    it('checkStepBodySchema trims the answer, bounds it to 1..500 and rejects unknown keys', () => {
      expect(checkStepBodySchema.parse({})).toEqual({});
      expect(checkStepBodySchema.parse({ answer: '  nginx ' })).toEqual({ answer: 'nginx' });
      expect(() => checkStepBodySchema.parse({ answer: '   ' })).toThrow();
      expect(() => checkStepBodySchema.parse({ answer: 'x'.repeat(501) })).toThrow();
      expect(() => checkStepBodySchema.parse({ answer: 'a', stepId: 's1' })).toThrow();
    });

    it('emptyBodySchema accepts only {}', () => {
      expect(emptyBodySchema.parse({})).toEqual({});
      expect(() => emptyBodySchema.parse({ x: 1 })).toThrow();
    });
  });

  describe('spec bodies, confirm and test-run', () => {
    it('saveLabSpecSchema requires a spec key; validateLabSpecSchema accepts anything', () => {
      expect(() => saveLabSpecSchema.parse({})).toThrow();
      expect(saveLabSpecSchema.parse({ spec: { version: 3 } })).toEqual({ spec: { version: 3 } });
      expect(validateLabSpecSchema.parse({ spec: { version: 1, junk: true } })).toEqual({ spec: { version: 1, junk: true } });
      expect(() => validateLabSpecSchema.parse({ spec: {}, other: 1 })).toThrow();
    });

    it('confirmQuerySchema reads ?confirm=1|true as true and defaults to false', () => {
      expect(confirmQuerySchema.parse({}).confirm).toBe(false);
      expect(confirmQuerySchema.parse({ confirm: '1' }).confirm).toBe(true);
      expect(confirmQuerySchema.parse({ confirm: 'true' }).confirm).toBe(true);
      expect(confirmQuerySchema.parse({ confirm: '0' }).confirm).toBe(false);
      expect(() => confirmQuerySchema.parse({ confirm: 'yes' })).toThrow();
    });

    it('testRunSchema takes a step id and an optional reset, nothing else', () => {
      expect(testRunSchema.parse({ stepId: 's1' })).toEqual({ stepId: 's1' });
      expect(testRunSchema.parse({ stepId: 's1', reset: true })).toEqual({ stepId: 's1', reset: true });
      expect(() => testRunSchema.parse({})).toThrow();
      expect(() => testRunSchema.parse({ stepId: 'S 1' })).toThrow();
      expect(() => testRunSchema.parse({ stepId: 's1', instanceId: 3 })).toThrow();
    });
  });

  describe('AI mentor optional ids', () => {
    it('message body accepts no ids, one id or both and rejects non-positive ids', () => {
      expect(aiMentorMessageSchema.parse({ message: 'hi' })).toEqual({ message: 'hi' });
      expect(aiMentorMessageSchema.parse({ message: 'hi', labId: 4 })).toEqual({ message: 'hi', labId: 4 });
      expect(() => aiMentorMessageSchema.parse({ message: 'hi', labId: 0 })).toThrow();
      expect(() => aiMentorMessageSchema.parse({ message: 'hi', lessonId: '3' })).toThrow();
    });

    it('query coerces optional numeric ids and leaves them undefined when absent', () => {
      expect(aiMentorQuerySchema.parse({})).toEqual({});
      expect(aiMentorQuerySchema.parse({ lessonId: '3', labId: '4' })).toEqual({ lessonId: 3, labId: 4 });
      expect(() => aiMentorQuerySchema.parse({ labId: '-1' })).toThrow();
    });
  });

  describe('lab slug (create) and track difficulty', () => {
    it('create requires difficultyId and accepts kebab slugs', () => {
      expect(() => createTrackSchema.parse({ trackName: 'DevOps', slug: 'devops' })).toThrow();
      expect(
        createLabSchema.parse({ labName: 'Linux', slug: 'c01-m01-linux', difficultyId: 1, labType: 'vip_lab' }).slug,
      ).toBe('c01-m01-linux');
    });
  });
});
