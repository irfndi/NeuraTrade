export interface RateLimiterOptions {
  tokensPerSecond: number;
  maxTokens?: number;
}

/** Hard cap on queued waiters: beyond this, fail fast instead of buffering
 *  unbounded pending promises under a stalled backend. */
const MAX_WAITERS = 1000;

export class RateLimiter {
  private tokens: number;
  private readonly maxTokens: number;
  private readonly refillIntervalMs: number;
  private lastRefill: number;
  private readonly waiters: Array<() => void> = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RateLimiterOptions) {
    this.maxTokens = options.maxTokens ?? options.tokensPerSecond;
    this.tokens = this.maxTokens;
    this.refillIntervalMs = 1000 / options.tokensPerSecond;
    this.lastRefill = Date.now();
  }

  /**
   * FIFO acquisition: waiters queue in arrival order and a single drain
   * timer grants tokens — the previous sleep-and-recurse design woke every
   * waiter per refill interval (thundering herd, starvable, unbounded).
   */
  async acquireToken(): Promise<void> {
    this.refillTokens();

    if (this.waiters.length === 0 && this.tokens >= 1) {
      this.tokens -= 1;
      return;
    }

    if (this.waiters.length >= MAX_WAITERS) {
      throw new Error("Rate limiter queue full");
    }

    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      this.scheduleDrain();
    });
  }

  private scheduleDrain(): void {
    if (this.drainTimer !== null) return;
    this.drainTimer = setTimeout(() => this.drain(), this.refillIntervalMs);
  }

  private drain(): void {
    this.drainTimer = null;
    this.refillTokens();
    while (this.tokens >= 1 && this.waiters.length > 0) {
      this.tokens -= 1;
      const grant = this.waiters.shift();
      grant?.();
    }
    if (this.waiters.length > 0) {
      this.scheduleDrain();
    }
  }

  tryAcquireToken(): boolean {
    this.refillTokens();

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }

    return false;
  }

  private refillTokens(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    const tokensToAdd = elapsed / this.refillIntervalMs;

    if (tokensToAdd >= 1) {
      this.tokens = Math.min(this.maxTokens, this.tokens + tokensToAdd);
      this.lastRefill = now;
    }
  }

  getAvailableTokens(): number {
    this.refillTokens();
    return Math.floor(this.tokens);
  }
}

export function createRateLimiter(
  tokensPerSecond: number,
  maxTokens?: number,
): RateLimiter {
  return new RateLimiter({ tokensPerSecond, maxTokens });
}

export const DEFAULT_RATE_LIMIT = 30;
