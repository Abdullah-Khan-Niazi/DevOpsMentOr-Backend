import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceReadinessAdapter } from '../../../src/features/labs/adapters/service-readiness.adapter';
import { ServiceReadinessService } from '../../../src/features/labs/services/ServiceReadinessService';
import { AppError, ConflictError, NotFoundError } from '../../../src/shared/errors';

vi.mock('../../../src/app/config', () => ({
  env: {
    CONTAINER_ORCHESTRATION_API_URL: 'http://orchestrator.test:9000/',
    CONTAINER_ORCHESTRATION_API_KEY: 'test-orchestrator-key',
  },
}));
vi.mock('../../../src/features/labs/repositories/labs.repository', () => ({ labsRepository: {} }));
vi.mock('../../../src/shared/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('ServiceReadinessAdapter', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('calls the engine ready route with the bearer key and returns the flag', async () => {
    fetchMock.mockResolvedValueOnce(json({ ready: true }));
    await expect(new ServiceReadinessAdapter().isPortReady(42, 8080)).resolves.toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://orchestrator.test:9000/instances/42/ports/8080/ready');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer test-orchestrator-key' } });
    fetchMock.mockResolvedValueOnce(json({ ready: false }));
    await expect(new ServiceReadinessAdapter().isPortReady(42, 8080)).resolves.toBe(false);
  });

  it('maps an engine 404 to NotFound and other failures to 503', async () => {
    fetchMock.mockResolvedValueOnce(json({ code: 'PORT_NOT_EXPOSED' }, 404));
    await expect(new ServiceReadinessAdapter().isPortReady(42, 80)).rejects.toBeInstanceOf(NotFoundError);
    fetchMock.mockResolvedValueOnce(json({}, 500));
    await expect(new ServiceReadinessAdapter().isPortReady(42, 80)).rejects.toMatchObject({ statusCode: 503 });
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(new ServiceReadinessAdapter().isPortReady(42, 80)).rejects.toBeInstanceOf(AppError);
    fetchMock.mockResolvedValueOnce(json({ nope: true }));
    await expect(new ServiceReadinessAdapter().isPortReady(42, 80)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('refuses an invalid port before calling the engine', async () => {
    await expect(new ServiceReadinessAdapter().isPortReady(42, 0)).rejects.toThrow('Invalid');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ServiceReadinessService', () => {
  function make(instance: unknown, ready = true) {
    const repo = { findInstanceForUser: vi.fn(async () => instance) };
    const readiness = { isPortReady: vi.fn(async () => ready) };
    return { service: new ServiceReadinessService({ repo, readiness } as never), repo, readiness };
  }

  it('checks ownership with the caller id and returns the engine answer', async () => {
    const { service, repo, readiness } = make({ instanceId: 42, status: 'running' }, false);
    await expect(service.isServiceReady(7, 42, 8080)).resolves.toEqual({ ready: false });
    expect(repo.findInstanceForUser).toHaveBeenCalledWith(7, 42);
    expect(readiness.isPortReady).toHaveBeenCalledWith(42, 8080);
  });

  it("404s an instance that is not the caller's without touching the engine", async () => {
    const { service, readiness } = make(null);
    await expect(service.isServiceReady(7, 42, 8080)).rejects.toBeInstanceOf(NotFoundError);
    expect(readiness.isPortReady).not.toHaveBeenCalled();
  });

  it('409s an instance that is not running', async () => {
    const { service, readiness } = make({ instanceId: 42, status: 'stopped' });
    await expect(service.isServiceReady(7, 42, 8080)).rejects.toBeInstanceOf(ConflictError);
    expect(readiness.isPortReady).not.toHaveBeenCalled();
  });
});
