/** Measures wall time only while the authoritative media element advances. Seeking is a
 * discontinuity, not listening. The media clock bounds monotonic elapsed time, so a stalled
 * or suspended player cannot accrue a long interval merely because timers were throttled. */
export class ActualPlayClock {
  private active = false;
  private stamp = 0;
  private position = 0;
  private rate = 1;
  milliseconds = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  start(position: number, rate: number): void {
    if (this.active) return;
    this.active = true;
    this.stamp = this.now();
    this.position = position;
    this.rate = rate;
  }

  sample(position: number, rate: number): void {
    if (!this.active) return;
    const now = this.now();
    const elapsed = Math.max(0, now - this.stamp);
    const advance = Math.max(0, position - this.position) * 1000 / Math.max(0.01, this.rate);
    if (Number.isFinite(advance)) this.milliseconds += Math.min(elapsed, advance);
    this.stamp = now;
    this.position = position;
    this.rate = rate;
  }

  stop(position: number, rate: number): void {
    this.sample(position, rate);
    this.active = false;
  }

  /** Called on seeking before the new position can be sampled. */
  discontinuity(): void {
    this.active = false;
  }
}
