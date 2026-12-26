import { afterEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { InMemoryStorage } from "./test-helpers.js";
import { WATCHDOG_PASS_MS, type WatchClock } from "./stale.js";
import type { Loader } from "./loader.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("starts no watchdog pass while the last one runs, and keeps the watch clock going", async () => {
  vi.useFakeTimers();
  let clock: WatchClock | undefined;
  const storage = new InMemoryStorage();
  vi.spyOn(storage, "readWatchClock").mockImplementation(() => clock);
  vi.spyOn(storage, "writeWatchClock").mockImplementation(next => {
    clock = next;
  });
  const engine = new Engine(storage, {} as Loader);
  let end = (): void => {};
  const pass = vi.spyOn(engine, "watchdogPass").mockImplementation(
    () =>
      new Promise<string[]>(resolve => {
        end = () => resolve([]);
      }),
  );
  engine.armWatchdog();

  await vi.advanceTimersByTimeAsync(3 * WATCHDOG_PASS_MS);
  expect(pass).toHaveBeenCalledTimes(1);
  expect(clock?.last).toBe(Date.now());

  end();
  await vi.advanceTimersByTimeAsync(WATCHDOG_PASS_MS);
  expect(pass).toHaveBeenCalledTimes(2);
  end();
});
