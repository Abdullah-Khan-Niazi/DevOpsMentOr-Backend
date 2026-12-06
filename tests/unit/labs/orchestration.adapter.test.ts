import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContainerOrchestrationAdapter } from '../../../src/features/labs/adapters/container-orchestration.adapter';
import { AppError } from '../../../src/shared/errors';

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

vi.mock('../../../src/app/config', () => ({
  env: {
    CONTAINER_ORCHESTRATION_API_URL: 'http://orchestrator.test:9000/',
    CONTAINER_ORCHESTRATION_API_KEY: 'test-orchestrator-key',
  },
}));

vi.mock('../../../src/shared/logger', () => ({ logger: loggerMock }));

const BASE = 'http://orchestrator.test:9000';
const SECRET_COMMAND = 'cat /etc/shadow-test-marker';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ContainerOrchestrationAdapter', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let adapter: ContainerOrchestrationAdapter;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    loggerMock.error.mockClear();
    loggerMock.warn.mockClear();
    adapter = new ContainerOrchestrationAdapter();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects an exec response without exitCode instead of defaulting it to 0', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ stdout: 'ok' }));

    const failure = adapter.executeCommand(7, SECRET_COMMAND);

    await expect(failure).rejects.toBeInstanceOf(AppError);
    await expect(failure).rejects.toMatchObject({
      statusCode: 503,
      errors: [{ code: 'LAB_ENV_UNREACHABLE' }],
    });
    const logged = JSON.stringify(loggerMock.error.mock.calls);
    expect(logged).not.toContain(SECRET_COMMAND);
  });

  it('reports an aborted exec as timedOut with exit code 124 (never a pass)', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'));

    const result = await adapter.executeCommand(7, 'sleep 99', { timeoutMs: 1000 });

    expect(result).toMatchObject({ timedOut: true, exitCode: 124, stdout: '', stderr: '' });
  });

  it('returns null for a 404 instance lookup', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":"not found"}', { status: 404 }));

    await expect(adapter.getInstance(7)).resolves.toBeNull();
  });

  it('maps a 500 from an instance call to 503 LAB_ENV_UNREACHABLE', async () => {
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));

    await expect(adapter.getInstance(7)).rejects.toMatchObject({
      statusCode: 503,
      errors: [{ code: 'LAB_ENV_UNREACHABLE' }],
    });
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ status: 500, instanceId: 7 }),
      expect.any(String),
    );
  });

  it('sends the bearer key, redirect error policy and a validated exec body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ exitCode: 0, stdout: 'hello\n' }));

    const result = await adapter.executeCommand(7, 'echo hello', { timeoutMs: 15000 });

    expect(result).toMatchObject({ exitCode: 0, stdout: 'hello\n', timedOut: false, stderr: '' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${BASE}/instances/7/exec`);
    expect(init.headers.Authorization).toBe('Bearer test-orchestrator-key');
    expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toEqual({ command: 'echo hello', timeoutMs: 15000 });
  });

  it('creates an instance from the engine v2 body and maps terminalUrl and services', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        instanceId: 7,
        status: 'running',
        terminalUrl: 'http://proxy.test/i/tok/terminal/',
        services: [{ port: 8080, label: 'App', url: 'http://proxy.test/i/tok/svc/8080/' }],
        expiresAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const input = {
      instanceId: 7,
      image: 'devopsmentor/tc-docker:1',
      cpuCores: 2,
      ramMb: 2048,
      shellUser: 'root' as const,
      exposedPorts: [{ port: 8080, label: 'App' }],
      requiresSysbox: true,
      ttlSeconds: 3600,
    };

    const endpoint = await adapter.createInstance(input);

    expect(endpoint).toEqual({
      terminalUrl: 'http://proxy.test/i/tok/terminal/',
      services: [{ port: 8080, label: 'App', url: 'http://proxy.test/i/tok/svc/8080/' }],
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/instances`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual(input);
    expect(body).not.toHaveProperty('rootPassword');
  });

  it('lists engine images (bare array or enveloped) and maps failures to LAB_ENV_UNREACHABLE', async () => {
    const image = {
      name: 'python',
      reference: 'devopsmentor/tc-python:1',
      toolchain: 'python',
      shellUser: 'student',
      exposedPorts: [],
      requiresSysbox: false,
      description: 'Python',
      sizeBytes: 123,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse([image]));
    await expect(adapter.listImages()).resolves.toEqual([image]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: [image] }));
    await expect(adapter.listImages()).resolves.toEqual([image]);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${BASE}/images`);

    fetchMock.mockResolvedValueOnce(new Response('down', { status: 500 }));
    await expect(adapter.listImages()).rejects.toMatchObject({
      statusCode: 503,
      errors: [{ code: 'LAB_ENV_UNREACHABLE' }],
    });
  });

  it('reads the terminal URL and services of a live instance', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ instanceId: 7, status: 'running', terminalUrl: 'http://proxy.test/i/tok/terminal/' }),
    );
    await expect(adapter.getInstance(7)).resolves.toEqual({
      terminalUrl: 'http://proxy.test/i/tok/terminal/',
      services: [],
      status: 'running',
    });
  });

  it('checkHealth returns available=true on 200 and assertReachable throws 503 LAB_ENV_UNREACHABLE on outage', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok' }));
    await expect(adapter.checkHealth()).resolves.toEqual({ available: true });

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(adapter.checkHealth()).resolves.toMatchObject({ available: false });

    fetchMock.mockResolvedValueOnce(new Response('down', { status: 503 }));
    await expect(adapter.assertReachable()).rejects.toMatchObject({
      statusCode: 503,
      errors: [{ code: 'LAB_ENV_UNREACHABLE' }],
    });
  });
});
