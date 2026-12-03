import { afterEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ engine: { element: null as unknown, on: vi.fn() } }));
vi.mock("../../src/renderer/audio/engine", () => ({ audioEngine: mock.engine }));

class Media extends EventTarget {
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  ended = false;
  seeking = false;
  error = null;
  readyState = 4;
}

describe("play time service", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); vi.clearAllMocks(); });
  it("persists idempotent session marks, restores them after restart, and recovers after waiting", async () => {
    vi.useFakeTimers();
    const rows = new Map<string, number>();
    const api = {
      get: vi.fn(async () => [...rows.values()].reduce((a, b) => a + b, 0)),
      save: vi.fn(async (id: string, ms: number) => { rows.set(id, Math.max(rows.get(id) ?? 0, ms)); }),
    };
    const windowMock = Object.assign(new EventTarget(), { setInterval, cadence: { actualPlayTime: api } });
    vi.stubGlobal("window", windowMock);
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    const first = new Media(); mock.engine.element = first;
    const service = await import("../../src/renderer/audio/playTimeService");
    first.paused = false; first.dispatchEvent(new Event("playing"));
    now = 10000; first.currentTime = 10; first.dispatchEvent(new Event("waiting"));
    now = 30000; first.dispatchEvent(new Event("playing"));
    now = 35000; first.currentTime = 15; first.paused = true; first.dispatchEvent(new Event("pause"));
    await service.flushActualPlayTime();
    await service.flushActualPlayTime();
    expect(await service.getActualPlaySeconds()).toBe(15);
    expect(api.save).toHaveBeenCalledTimes(1);
    vi.resetModules();
    const second = new Media(); mock.engine.element = second;
    const restarted = await import("../../src/renderer/audio/playTimeService");
    expect(await restarted.getActualPlaySeconds()).toBe(15);
    second.paused = false; second.dispatchEvent(new Event("playing"));
    now += 5000; second.currentTime = 5; second.paused = true; second.dispatchEvent(new Event("pause"));
    await restarted.flushActualPlayTime();
    expect([...rows.values()].reduce((a, b) => a + b, 0)).toBe(20000);
  });
});
