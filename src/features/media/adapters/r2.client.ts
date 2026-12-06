import {
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../../app/config';
import { HTTP_STATUS } from '../../../shared/constants/http-status';
import { AppError, ERROR_CODES } from '../../../shared/errors';
import { logger } from '../../../shared/logger';

/**
 * Generic Cloudflare R2 (S3-compatible) helpers shared by the Slides/curriculum
 * readers and the admin media manager. Moved out of SlidesService unchanged in
 * behaviour; the object operations at the bottom are used by features/media only.
 */

export interface R2ListedObject {
  key: string;
  fileName: string;
}

export interface R2ObjectInfo {
  key: string;
  sizeBytes: number;
  etag: string;
  lastModified: Date | null;
}

export interface R2Listing {
  objects: R2ObjectInfo[];
  /** Full prefixes ending in `/` (delimiter listing). */
  folders: string[];
}

export interface R2HeadInfo {
  sizeBytes: number;
  contentType: string | null;
  etag: string;
}

let cachedClient: S3Client | null = null;

export function isR2Configured(): boolean {
  return Boolean(
    env.R2_ENDPOINT && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET,
  );
}

export function r2Client(): S3Client {
  cachedClient ??= new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  return cachedClient;
}

export async function presignR2Object(
  key: string,
  ttlSeconds: number,
  disposition: 'inline' | 'attachment' = 'inline',
  contentType?: string,
): Promise<string> {
  if (!isR2Configured()) {
    throw new AppError('Slides are not available right now.', HTTP_STATUS.SERVICE_UNAVAILABLE, [
      { code: ERROR_CODES.SLIDES_UNAVAILABLE },
    ]);
  }
  const safeName = key.split('/').pop()?.replaceAll('"', '') ?? 'resource';
  const contentDisposition =
    disposition === 'attachment' ? `attachment; filename="${safeName}"` : 'inline';
  try {
    return await getSignedUrl(
      r2Client(),
      new GetObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: key,
        ...(contentType ? { ResponseContentType: contentType } : {}),
        ResponseContentDisposition: contentDisposition,
      }),
      { expiresIn: ttlSeconds },
    );
  } catch (error) {
    logger.error({ err: error, key }, 'R2 presign failed');
    throw new AppError('Slides are not available right now.', HTTP_STATUS.SERVICE_UNAVAILABLE, [
      { code: ERROR_CODES.SLIDES_UNAVAILABLE },
    ]);
  }
}

export async function listR2ObjectsByPrefix(prefix: string): Promise<R2ListedObject[]> {
  if (!isR2Configured()) return [];
  try {
    const response = await r2Client().send(
      new ListObjectsV2Command({
        Bucket: env.R2_BUCKET,
        Prefix: prefix,
        MaxKeys: 50,
      }),
    );
    const items = response.Contents ?? [];
    return items
      .filter(
        (entry): entry is { Key: string } =>
          typeof entry.Key === 'string' && !entry.Key.endsWith('/'),
      )
      .map((entry) => ({
        key: entry.Key,
        fileName: entry.Key.split('/').pop() ?? entry.Key,
      }));
  } catch (error) {
    logger.warn({ err: error, prefix }, 'R2 list objects failed; returning empty list');
    return [];
  }
}

/* ── Media manager operations ─────────────────────────────────────────── */

/** Throws a 503 when R2 credentials are missing (media admin only). */
export function requireR2(): void {
  if (!isR2Configured()) {
    throw new AppError('Media storage is not configured.', HTTP_STATUS.SERVICE_UNAVAILABLE, [
      { code: ERROR_CODES.MEDIA_STORAGE_UNAVAILABLE },
    ]);
  }
}

function storageError(error: unknown, operation: string, key?: string): AppError {
  logger.error({ err: error, key, operation }, 'R2 operation failed');
  return new AppError(
    'Media storage is not available right now.',
    HTTP_STATUS.SERVICE_UNAVAILABLE,
    [{ code: ERROR_CODES.MEDIA_STORAGE_UNAVAILABLE }],
  );
}

function stripEtag(etag: string | undefined): string {
  return (etag ?? '').replaceAll('"', '');
}

/** Encodes each segment so keys with spaces or parentheses survive CopySource. */
function encodeCopySource(key: string): string {
  return `${env.R2_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

export async function presignR2Put(
  key: string,
  contentType: string,
  ttlSeconds: number,
): Promise<string> {
  requireR2();
  try {
    return await getSignedUrl(
      r2Client(),
      new PutObjectCommand({ Bucket: env.R2_BUCKET, Key: key, ContentType: contentType }),
      { expiresIn: ttlSeconds },
    );
  } catch (error) {
    throw storageError(error, 'presignPut', key);
  }
}

export async function createR2MultipartUpload(key: string, contentType: string): Promise<string> {
  requireR2();
  try {
    const response = await r2Client().send(
      new CreateMultipartUploadCommand({
        Bucket: env.R2_BUCKET,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!response.UploadId) throw new Error('CreateMultipartUpload returned no UploadId');
    return response.UploadId;
  } catch (error) {
    throw storageError(error, 'createMultipartUpload', key);
  }
}

export async function presignR2UploadPart(
  key: string,
  uploadId: string,
  partNumber: number,
  ttlSeconds: number,
): Promise<string> {
  requireR2();
  try {
    return await getSignedUrl(
      r2Client(),
      new UploadPartCommand({
        Bucket: env.R2_BUCKET,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: ttlSeconds },
    );
  } catch (error) {
    throw storageError(error, 'presignUploadPart', key);
  }
}

export async function completeR2MultipartUpload(
  key: string,
  uploadId: string,
  parts: { partNumber: number; etag: string }[],
): Promise<void> {
  requireR2();
  try {
    await r2Client().send(
      new CompleteMultipartUploadCommand({
        Bucket: env.R2_BUCKET,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((part) => ({ PartNumber: part.partNumber, ETag: `"${stripEtag(part.etag)}"` })),
        },
      }),
    );
  } catch (error) {
    throw storageError(error, 'completeMultipartUpload', key);
  }
}

/** Returns null when the object does not exist. */
export async function headR2Object(key: string): Promise<R2HeadInfo | null> {
  requireR2();
  try {
    const response = await r2Client().send(
      new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: key }),
    );
    return {
      sizeBytes: Number(response.ContentLength ?? 0),
      contentType: response.ContentType ?? null,
      etag: stripEtag(response.ETag),
    };
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    const name = (error as { name?: string }).name;
    if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') return null;
    throw storageError(error, 'headObject', key);
  }
}

export async function copyR2Object(fromKey: string, toKey: string): Promise<void> {
  requireR2();
  try {
    await r2Client().send(
      new CopyObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: toKey,
        CopySource: encodeCopySource(fromKey),
      }),
    );
  } catch (error) {
    throw storageError(error, 'copyObject', fromKey);
  }
}

export async function deleteR2Object(key: string): Promise<void> {
  requireR2();
  try {
    await r2Client().send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
  } catch (error) {
    throw storageError(error, 'deleteObject', key);
  }
}

/**
 * Lists every object under `prefix` with a `/` delimiter (one folder level),
 * following continuation tokens. Folder prefixes are returned in full.
 */
export async function listR2Level(prefix: string): Promise<R2Listing> {
  requireR2();
  const objects: R2ObjectInfo[] = [];
  const folders: string[] = [];
  let continuationToken: string | undefined;
  try {
    do {
      const response = await r2Client().send(
        new ListObjectsV2Command({
          Bucket: env.R2_BUCKET,
          Prefix: prefix,
          Delimiter: '/',
          ContinuationToken: continuationToken,
        }),
      );
      for (const entry of response.Contents ?? []) {
        if (!entry.Key || entry.Key.endsWith('/')) continue;
        objects.push({
          key: entry.Key,
          sizeBytes: Number(entry.Size ?? 0),
          etag: stripEtag(entry.ETag),
          lastModified: entry.LastModified ?? null,
        });
      }
      for (const common of response.CommonPrefixes ?? []) {
        if (common.Prefix) folders.push(common.Prefix);
      }
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
  } catch (error) {
    throw storageError(error, 'listObjects', prefix);
  }
  return { objects, folders };
}

/** Lists every object under `prefix` (no delimiter), following continuation tokens. */
export async function listAllR2Objects(prefix: string): Promise<R2ObjectInfo[]> {
  requireR2();
  const objects: R2ObjectInfo[] = [];
  let continuationToken: string | undefined;
  try {
    do {
      const response = await r2Client().send(
        new ListObjectsV2Command({
          Bucket: env.R2_BUCKET,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const entry of response.Contents ?? []) {
        if (!entry.Key || entry.Key.endsWith('/')) continue;
        objects.push({
          key: entry.Key,
          sizeBytes: Number(entry.Size ?? 0),
          etag: stripEtag(entry.ETag),
          lastModified: entry.LastModified ?? null,
        });
      }
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
  } catch (error) {
    throw storageError(error, 'listAllObjects', prefix);
  }
  return objects;
}
