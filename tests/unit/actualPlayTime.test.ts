import { describe, expect, it } from "vitest";
import { ActualPlayClock } from "../../src/renderer/audio/actualPlayTime";

describe("actual play clock", () => {
  it("counts 30 minutes regardless of track starts and ignores duplicate starts", () => {
    let now = 0;
    const clock = new ActualPlayClock(() => now);
    for (let track = 0; track < 60; track++) {
      clock.start(0, 1);
      clock.start(0, 1);
      now += 30000;
      clock.stop(30, 1);
      clock.stop(30, 1);
    }
    expect(clock.milliseconds).toBe(1800000);
  });
  it("excludes pauses, buffering, seeks and rapid transitions", () => {
    let now = 0;
    const clock = new ActualPlayClock(() => now);
    clock.start(0, 1);
    now += 1234; clock.stop(1.234, 1);
    now += 20000; clock.start(1.234, 1);
    now += 250; clock.stop(1.484, 1); // waiting
    now += 40000; clock.start(1.484, 1);
    now += 10; clock.stop(1.494, 1); // seek boundary
    clock.discontinuity();
    now += 1000; clock.start(200, 1);
    now += 20; clock.stop(200.02, 1);
    expect(clock.milliseconds).toBeCloseTo(1514, 5);
  });
  it("uses media progress to bound throttled or suspended intervals and handles rate changes", () => {
    let now = 0;
    const clock = new ActualPlayClock(() => now);
    clock.start(0, 1);
    now += 600000; clock.sample(600, 2); // throttled but playing
    now += 600000; clock.sample(620, 2); // suspended most of interval
    now += 5000; clock.stop(630, 2);
    expect(clock.milliseconds).toBe(615000);
  });
});
