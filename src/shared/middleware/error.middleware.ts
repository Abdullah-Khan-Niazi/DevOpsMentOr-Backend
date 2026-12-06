import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../errors';
import { HTTP_STATUS, type HttpStatusCode } from '../constants';
import { sendFailure } from '../utils';
import { logger } from '../logger';

export function errorMiddleware(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
): Response {
  if (err instanceof ZodError) {
    const errors = err.errors.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    logger.warn({ path: _req.path, method: _req.method, errors }, 'Request validation failed');
    const firstMessage = errors[0]?.message;
    const message = firstMessage || 'Validation failed.';
    return sendFailure(res, message, HTTP_STATUS.UNPROCESSABLE_ENTITY, errors);
  }

  if (err instanceof AppError) {
    if (!err.isOperational) {
      logger.error({ err }, 'Non-operational application error');
    }
    const retryAfterSeconds = readRetryAfterSeconds(err.errors);
    if (retryAfterSeconds !== null) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
    }
    return sendFailure(res, err.message, err.statusCode, err.errors);
  }

  // body-parser and other http-errors style failures (malformed JSON, payload too large,
  // unsupported charset) are client errors, not 500s.
  const clientError = readExposedClientError(err);
  if (clientError) {
    logger.warn(
      { path: _req.path, method: _req.method, type: clientError.type },
      'Rejected request body',
    );
    return sendFailure(res, clientError.message, clientError.status);
  }

  logger.error({ err }, 'Unhandled error');
  return sendFailure(res, 'An unexpected error occurred.', HTTP_STATUS.INTERNAL_SERVER_ERROR);
}

/**
 * 429 / cooldown errors carry `{ code, retryAfterSeconds }` as their first
 * detail; mirror it into the standard `Retry-After` header (whole seconds,
 * never negative) so clients and proxies can back off without parsing the body.
 */
function readRetryAfterSeconds(errors: unknown[]): number | null {
  const first = errors[0];
  if (typeof first !== 'object' || first === null) return null;
  const value = (first as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.ceil(value));
}

const CLIENT_ERRORS: Record<string, { status: HttpStatusCode; message: string }> = {
  'entity.parse.failed': {
    status: HTTP_STATUS.BAD_REQUEST,
    message: 'The request body is not valid JSON.',
  },
  'entity.too.large': {
    status: HTTP_STATUS.PAYLOAD_TOO_LARGE,
    message: 'The request body is too large.',
  },
  'charset.unsupported': {
    status: HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
    message: 'The request body charset is not supported.',
  },
  'encoding.unsupported': {
    status: HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
    message: 'The request body encoding is not supported.',
  },
};

/** Status + safe message for an http-errors style 4xx marked `expose` (body-parser failures). */
function readExposedClientError(
  err: unknown,
): { status: HttpStatusCode; message: string; type: string } | null {
  if (typeof err !== 'object' || err === null) return null;
  const candidate = err as {
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
    type?: unknown;
  };
  const status = typeof candidate.status === 'number' ? candidate.status : candidate.statusCode;
  if (typeof status !== 'number' || status < 400 || status > 499 || candidate.expose !== true) {
    return null;
  }
  const type = typeof candidate.type === 'string' ? candidate.type : 'client.error';
  const known = CLIENT_ERRORS[type];
  return {
    status: known?.status ?? HTTP_STATUS.BAD_REQUEST,
    message: known?.message ?? 'The request could not be processed.',
    type,
  };
}
