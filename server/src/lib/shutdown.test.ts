import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isShuttingDown, resetShutdownStateForTests, shutdown, type ShutdownDeps } from './shutdown.js';

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function deps(server: http.Server, overrides: Partial<ShutdownDeps> = {}): ShutdownDeps {
  return {
    server,
    stopJobs: vi.fn(),
    drainJobs: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    timeoutMs: 2_000,
    exit: vi.fn(),
    log: () => {},
    ...overrides,
  };
}

afterEach(() => resetShutdownStateForTests());

describe('graceful shutdown', () => {
  it('lets an in-flight request finish, then stops jobs, closes and exits 0', async () => {
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const handlerEntered = new Promise<void>((r) => { entered = r; });
    const { server, url } = await startServer((_req, res) => {
      release = () => res.end('done');
      entered();
    });
    const inFlight = fetch(`${url}/slow`).then((r) => r.text());
    await handlerEntered;

    const d = deps(server);
    const stopping = shutdown(d, 'SIGTERM');
    expect(isShuttingDown()).toBe(true);
    expect(d.stopJobs).toHaveBeenCalledOnce();

    // New connections are refused once shutdown starts.
    await expect(fetch(`${url}/new`)).rejects.toThrow();

    release();
    await expect(inFlight).resolves.toBe('done');
    await stopping;
    expect(d.drainJobs).toHaveBeenCalledOnce();
    expect(d.close).toHaveBeenCalledOnce();
    expect(d.exit).toHaveBeenCalledWith(0);
  });

  it('waits for background work to drain', async () => {
    const { server } = await startServer((_req, res) => res.end());
    let finishJobs: () => void = () => {};
    const jobsDone = new Promise<void>((r) => { finishJobs = r; });
    const d = deps(server, { drainJobs: () => jobsDone });
    const stopping = shutdown(d, 'SIGTERM');
    await new Promise((r) => setTimeout(r, 50));
    expect(d.exit).not.toHaveBeenCalled();
    finishJobs();
    await stopping;
    expect(d.exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 without waiting on cleanup when work outlasts the deadline', async () => {
    const { server } = await startServer((_req, res) => res.end());
    const d = deps(server, { drainJobs: () => new Promise(() => {}), timeoutMs: 50 });
    await shutdown(d, 'SIGTERM');
    expect(d.close).not.toHaveBeenCalled();
    expect(d.exit).toHaveBeenCalledWith(1);
  });

  it('bounds cleanup by the same deadline', async () => {
    const { server } = await startServer((_req, res) => res.end());
    const d = deps(server, { close: () => new Promise(() => {}), timeoutMs: 100 });
    await shutdown(d, 'SIGTERM');
    expect(d.exit).toHaveBeenCalledWith(1);
  });

  it('exits at once on a second signal', async () => {
    const { server } = await startServer((_req, res) => res.end());
    const d = deps(server, { drainJobs: () => new Promise(() => {}), timeoutMs: 60_000 });
    void shutdown(d, 'SIGTERM');
    await shutdown(d, 'SIGINT');
    expect(d.exit).toHaveBeenCalledWith(1);
    server.closeAllConnections();
  });
});
