import { describe, expect, it } from 'vitest';
import { AppError, ERROR_CODES } from '../../../src/shared/errors';
import {
  MEDIA_KEY_MAX_LENGTH,
  assertAllowedMediaUpload,
  assertValidMediaKey,
  getMediaKeyError,
  isValidMediaKey,
  mediaMimeFromKey,
  mediaUploadInitBodySchema,
} from '../../../src/features/media/validators/media.validator';

const MB = 1024 * 1024;
const GB = 1024 * MB;

function errorOf(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected an AppError');
}

function codeOf(error: AppError): unknown {
  return (error.errors[0] as { code?: unknown } | undefined)?.code;
}

describe('media key rules', () => {
  it.each([
    'Slides/Module-1/Linux.pdf',
    'Slides/Module-2/b.pdf',
    'Videos/Lab 01 (intro)/clip_v2.mp4',
    'a',
    'Slides/Module-3/Build Tools.pdf',
  ])('accepts %s', (key) => {
    expect(isValidMediaKey(key)).toBe(true);
    expect(() => assertValidMediaKey(key)).not.toThrow();
  });

  it.each([
    ['empty', ''],
    ['parent traversal', 'Slides/../secret.pdf'],
    ['leading slash', '/Slides/a.pdf'],
    ['trailing slash', 'Slides/a/'],
    ['double slash', 'Slides//a.pdf'],
    ['dot segment', 'Slides/./a.pdf'],
    ['scheme colon', 'https://x/a.pdf'],
    ['backslash', 'Slides\\a.pdf'],
    ['unicode letter', 'Slides/Módulo.pdf'],
    ['question mark', 'Slides/a?.pdf'],
    ['hash', 'Slides/a#.pdf'],
  ])('rejects %s', (_label, key) => {
    expect(isValidMediaKey(key)).toBe(false);
    const error = errorOf(() => assertValidMediaKey(key));
    expect(error.statusCode).toBe(400);
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_INVALID_KEY);
  });

  it('accepts a key of exactly the maximum length and rejects one character more', () => {
    const atLimit = `a/${'b'.repeat(MEDIA_KEY_MAX_LENGTH - 2)}`;
    expect(atLimit.length).toBe(MEDIA_KEY_MAX_LENGTH);
    expect(getMediaKeyError(atLimit)).toBeNull();
    expect(getMediaKeyError(`${atLimit}x`)).toMatch(/at most 512/);
  });
});

describe('media upload rules', () => {
  it.each([
    ['application/pdf', 200 * MB],
    ['video/mp4', 2 * GB],
    ['video/webm', 1 * MB],
    ['image/png', 10 * MB],
    ['image/jpeg', 1],
    ['image/webp', 5 * MB],
    ['image/svg+xml', 10 * MB],
  ])('accepts %s at %d bytes', (contentType, sizeBytes) => {
    expect(() => assertAllowedMediaUpload(contentType, sizeBytes)).not.toThrow();
  });

  it.each([
    ['text/html'],
    ['application/x-msdownload'],
    ['image/gif'],
    ['video/quicktime'],
    ['application/octet-stream'],
  ])('rejects disallowed type %s with 415', (contentType) => {
    const error = errorOf(() => assertAllowedMediaUpload(contentType, 1024));
    expect(error.statusCode).toBe(415);
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_TYPE_NOT_ALLOWED);
  });

  it.each([
    ['application/pdf', 200 * MB + 1],
    ['video/mp4', 2 * GB + 1],
    ['image/png', 10 * MB + 1],
  ])('rejects oversized %s (%d bytes) with MEDIA_TOO_LARGE', (contentType, sizeBytes) => {
    const error = errorOf(() => assertAllowedMediaUpload(contentType, sizeBytes));
    expect(codeOf(error)).toBe(ERROR_CODES.MEDIA_TOO_LARGE);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects non-positive or non-integer size %s', (sizeBytes) => {
    expect(() => assertAllowedMediaUpload('application/pdf', sizeBytes)).toThrow();
  });
});

describe('mediaMimeFromKey', () => {
  it('maps known extensions case-insensitively and falls back to octet-stream', () => {
    expect(mediaMimeFromKey('Slides/Module-1/Linux.PDF')).toBe('application/pdf');
    expect(mediaMimeFromKey('Videos/x.jpeg')).toBe('image/jpeg');
    expect(mediaMimeFromKey('Videos/x.mp4')).toBe('video/mp4');
    expect(mediaMimeFromKey('Misc/readme')).toBe('application/octet-stream');
    expect(mediaMimeFromKey('Misc/archive.tar.gz')).toBe('application/octet-stream');
  });
});

describe('mediaUploadInitBodySchema', () => {
  it('parses a valid body and rejects an invalid key before any storage call', () => {
    expect(
      mediaUploadInitBodySchema.parse({
        key: 'Slides/Module-1/A.pdf',
        contentType: 'application/pdf',
        sizeBytes: 10,
      }),
    ).toEqual({ key: 'Slides/Module-1/A.pdf', contentType: 'application/pdf', sizeBytes: 10 });
    expect(() =>
      mediaUploadInitBodySchema.parse({
        key: '../A.pdf',
        contentType: 'application/pdf',
        sizeBytes: 10,
      }),
    ).toThrow();
  });
});
