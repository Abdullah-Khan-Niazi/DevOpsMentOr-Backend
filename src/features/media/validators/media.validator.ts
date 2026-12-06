import { z } from 'zod';
import { AppError, BadRequestError, ERROR_CODES, ValidationError } from '../../../shared/errors';
import { HTTP_STATUS } from '../../../shared/constants/http-status';

export const MEDIA_KEY_MAX_LENGTH = 512;
export const MEDIA_KEY_RE = /^[A-Za-z0-9 _.()/-]+$/;

/** Single presigned PUT is used at or below this size; larger files go multipart. */
export const MEDIA_SINGLE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const MEDIA_MULTIPART_PART_SIZE = 64 * 1024 * 1024;

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const MEDIA_TYPE_RULES: Readonly<
  Record<string, { maxBytes: number; extensions: string[] }>
> = {
  'application/pdf': { maxBytes: 200 * MB, extensions: ['pdf'] },
  'video/mp4': { maxBytes: 2 * GB, extensions: ['mp4'] },
  'video/webm': { maxBytes: 2 * GB, extensions: ['webm'] },
  'image/png': { maxBytes: 10 * MB, extensions: ['png'] },
  'image/jpeg': { maxBytes: 10 * MB, extensions: ['jpg', 'jpeg'] },
  'image/webp': { maxBytes: 10 * MB, extensions: ['webp'] },
  'image/svg+xml': { maxBytes: 10 * MB, extensions: ['svg'] },
};

/**
 * Returns a human reason when `key` is not a storable R2 key, else null.
 * Allowed: letters, digits, space, `_ . ( ) / -`; no empty or `.`/`..` segments,
 * no leading or trailing slash, at most 512 characters.
 */
export function getMediaKeyError(key: string): string | null {
  if (key.length === 0) return 'Key is required.';
  if (key.length > MEDIA_KEY_MAX_LENGTH)
    return `Key must be at most ${MEDIA_KEY_MAX_LENGTH} characters.`;
  if (!MEDIA_KEY_RE.test(key)) return 'Key contains characters that are not allowed.';
  if (key.includes('..')) return 'Key must not contain "..".';
  if (key.startsWith('/') || key.endsWith('/')) return 'Key must not start or end with "/".';
  if (key.split('/').some((segment) => segment === '' || segment === '.')) {
    return 'Key must not contain empty or "." segments.';
  }
  return null;
}

export function isValidMediaKey(key: string): boolean {
  return getMediaKeyError(key) === null;
}

/** Throws 400 MEDIA_INVALID_KEY when the key is not storable. */
export function assertValidMediaKey(key: string): void {
  const reason = getMediaKeyError(key);
  if (reason) {
    throw new BadRequestError(reason, [{ code: ERROR_CODES.MEDIA_INVALID_KEY }]);
  }
}

/** Throws 415 MEDIA_TYPE_NOT_ALLOWED or 422 MEDIA_TOO_LARGE for uploads outside the allowlist. */
export function assertAllowedMediaUpload(contentType: string, sizeBytes: number): void {
  const rule = MEDIA_TYPE_RULES[contentType];
  if (!rule) {
    throw new AppError('This file type is not allowed.', HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, [
      { code: ERROR_CODES.MEDIA_TYPE_NOT_ALLOWED, contentType },
    ]);
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new BadRequestError('File size must be a positive integer.');
  }
  if (sizeBytes > rule.maxBytes) {
    throw new ValidationError(`File is too large for ${contentType}.`, [
      { code: ERROR_CODES.MEDIA_TOO_LARGE, maxBytes: rule.maxBytes },
    ]);
  }
}

/** Best-effort MIME type from the key's extension (listings do not return content types). */
export function mediaMimeFromKey(key: string): string {
  const ext = key.includes('.') ? (key.split('.').pop() ?? '').toLowerCase() : '';
  for (const [mime, rule] of Object.entries(MEDIA_TYPE_RULES)) {
    if (rule.extensions.includes(ext)) return mime;
  }
  return 'application/octet-stream';
}

export function fileNameFromKey(key: string): string {
  return key.split('/').pop() ?? key;
}

const keySchema = z
  .string()
  .max(MEDIA_KEY_MAX_LENGTH, `Key must be at most ${MEDIA_KEY_MAX_LENGTH} characters.`)
  .refine((key) => isValidMediaKey(key), { message: 'Invalid object key.' });

export const mediaFileIdParamSchema = z.object({
  fileId: z.coerce.number().int().positive('Invalid id format.'),
});

export const mediaListQuerySchema = z.object({
  prefix: z.string().max(MEDIA_KEY_MAX_LENGTH).optional().default(''),
  q: z.string().trim().max(255).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export const mediaFolderQuerySchema = z.object({
  prefix: z.string().max(MEDIA_KEY_MAX_LENGTH).optional().default(''),
});

export const mediaSyncBodySchema = z.object({
  prefix: z.string().max(MEDIA_KEY_MAX_LENGTH).optional().default(''),
});

export const mediaUploadInitBodySchema = z.object({
  key: keySchema,
  contentType: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive(),
});

export const mediaUploadCompleteBodySchema = z
  .object({
    key: keySchema,
    uploadId: z.string().min(1).max(1024).optional(),
    parts: z
      .array(
        z.object({
          partNumber: z.number().int().min(1).max(10000),
          etag: z.string().min(1).max(256),
        }),
      )
      .min(1)
      .max(10000)
      .optional(),
    replaceFileId: z.number().int().positive().optional(),
  })
  .refine((body) => !body.uploadId || (body.parts && body.parts.length > 0), {
    message: 'parts are required when uploadId is given.',
    path: ['parts'],
  });

export const mediaRenameBodySchema = z.object({
  key: keySchema,
});

export const mediaDeleteQuerySchema = z.object({
  force: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export type MediaListQueryDto = z.infer<typeof mediaListQuerySchema>;
export type MediaFolderQueryDto = z.infer<typeof mediaFolderQuerySchema>;
export type MediaUploadInitBodyDto = z.infer<typeof mediaUploadInitBodySchema>;
export type MediaUploadCompleteBodyDto = z.infer<typeof mediaUploadCompleteBodySchema>;
export type MediaRenameBodyDto = z.infer<typeof mediaRenameBodySchema>;
export type MediaDeleteQueryDto = z.infer<typeof mediaDeleteQuerySchema>;
