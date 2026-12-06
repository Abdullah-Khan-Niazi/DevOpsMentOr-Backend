import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { errorMiddleware } from '../../../src/shared/middleware/error.middleware';
import { HTTP_STATUS } from '../../../src/shared/constants';

function mockResponse() {
  const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

const req = { path: '/x', method: 'POST' } as Request;
const next = vi.fn() as unknown as NextFunction;

/** Shape of the errors body-parser raises (http-errors with `expose`). */
function bodyParserError(type: string, status: number, expose = true): Error {
  return Object.assign(new Error('raw parser detail'), {
    type,
    status,
    statusCode: status,
    expose,
  });
}

describe('errorMiddleware client errors from body parsing', () => {
  it('answers malformed JSON with 400 and a safe message', () => {
    const res = mockResponse();
    errorMiddleware(
      bodyParserError('entity.parse.failed', 400),
      req,
      res as unknown as Response,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.BAD_REQUEST);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: 'The request body is not valid JSON.',
      errors: [],
    });
  });

  it('answers an oversized body with 413', () => {
    const res = mockResponse();
    errorMiddleware(
      bodyParserError('entity.too.large', 413),
      req,
      res as unknown as Response,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.PAYLOAD_TOO_LARGE);
  });

  it('never leaks the raw parser message for unknown 4xx types', () => {
    const res = mockResponse();
    errorMiddleware(bodyParserError('something.else', 400), req, res as unknown as Response, next);
    expect(res.status).toHaveBeenCalledWith(HTTP_STATUS.BAD_REQUEST);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'The request could not be processed.' }),
    );
  });

  it('keeps unexposed and 5xx errors as 500', () => {
    const hidden = mockResponse();
    errorMiddleware(
      bodyParserError('entity.parse.failed', 400, false),
      req,
      hidden as unknown as Response,
      next,
    );
    expect(hidden.status).toHaveBeenCalledWith(HTTP_STATUS.INTERNAL_SERVER_ERROR);

    const server = mockResponse();
    errorMiddleware(bodyParserError('x', 502), req, server as unknown as Response, next);
    expect(server.status).toHaveBeenCalledWith(HTTP_STATUS.INTERNAL_SERVER_ERROR);
  });
});
