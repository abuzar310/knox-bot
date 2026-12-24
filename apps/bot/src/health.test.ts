import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { startHealthServer } from "./health.js";
import { logger } from "./logger.js";

const open: http.Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

it("waits for its port while something else has it, and answers once it is free", async () => {
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
  const warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const other = http.createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const { port } = other.address() as AddressInfo;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const server = startHealthServer(port, () => ({ ready: true }));
  open.push(server);
  await vi.waitFor(() => expect(warned).toHaveBeenCalledTimes(1));
  expect(server.listening).toBe(false);
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.waitFor(() => expect(warned).toHaveBeenCalledTimes(2));

  await new Promise((resolve) => other.close(resolve));
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.waitFor(() => expect(server.listening).toBe(true));
  vi.useRealTimers();
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true });
});
