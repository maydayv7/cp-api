import type { RateLimitDecision, RateLimitRule, TryAcquire } from "../types";
import { emitEvent } from "./events";
import {
  RateLimitError,
  type RateLimitAction,
  type RateLimiterConfig,
} from "./rateLimiter";

interface SharedRateLimiterConfig extends RateLimiterConfig {
  platform: RateLimitRule["platform"];
  tryAcquire: TryAcquire;
}

/** The backend owns the tokens. The SDK owns waiting and cancellation. */
export class SharedRateLimiter {
  private readonly rule: RateLimitRule;
  private readonly tryAcquire: TryAcquire;
  private readonly maxWaitMs: number;
  private readonly action: RateLimitAction;
  private readonly pending = new Set<() => void>();
  private destroyed = false;

  constructor(config: SharedRateLimiterConfig) {
    this.rule = Object.freeze({
      platform: config.platform,
      requestsPerSecond: config.requestsPerSecond,
      burst: config.burst ?? Math.max(1, config.requestsPerSecond),
      strategy: config.strategy ?? "token-bucket",
    });
    this.tryAcquire = config.tryAcquire;
    this.maxWaitMs = config.maxWaitMs ?? 30_000;
    this.action = config.onRateLimit ?? "wait";
  }

  /** Check once for a health probe, regardless of the normal queuing policy. */
  public async tryOnce(timeoutMs: number): Promise<boolean> {
    const limit = Math.min(this.maxWaitMs || timeoutMs, timeoutMs);
    const result = await this._check(Date.now(), limit);
    return result.allowed;
  }

  public async acquire(): Promise<void> {
    const { platform } = this.rule;
    const start = Date.now();
    let delayMs = 0;

    while (true) {
      const result = await this._check(start, this.maxWaitMs, delayMs);
      if (result.allowed || this.action === "skip") return;

      const waitedMs = Date.now() - start;
      const retryAfterMs = Math.ceil(result.retryAfterMs);
      if (
        this.action === "throw" ||
        waitedMs + retryAfterMs >= this.maxWaitMs
      ) {
        throw new RateLimitError(
          `Rate limit exceeded for ${platform}. Retry in ${retryAfterMs}ms.`,
          waitedMs,
          retryAfterMs,
        );
      }

      // A denial gives a time to check again, never a reservation.
      if (!delayMs)
        emitEvent("rateLimit:wait", { platform, delayMs: retryAfterMs });
      delayMs = retryAfterMs;
    }
  }

  public destroy(): void {
    this.destroyed = true;
    for (const cancel of this.pending) cancel();
  }

  /** A retry and its backend call share the original request's deadline. */
  private async _check(
    start: number,
    maxWaitMs: number,
    delayMs = 0,
  ): Promise<RateLimitDecision> {
    const { rule, tryAcquire } = this;
    const { platform } = rule;
    const elapsed = () => Date.now() - start;
    const destroyed = () =>
      new RateLimitError("RateLimiter was destroyed.", elapsed());
    const expired = () =>
      new RateLimitError(`Rate limit wait expired for ${platform}.`, elapsed());
    const assertActive = () => {
      if (this.destroyed) throw destroyed();
      if (maxWaitMs > 0 && elapsed() >= maxWaitMs) throw expired();
    };

    assertActive();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let cancel: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(destroyed());
      this.pending.add(cancel);
      // Zero allows one backend call without queuing.
      if (maxWaitMs > 0)
        deadline = setTimeout(() => reject(expired()), maxWaitMs - elapsed());
    });

    try {
      if (delayMs) {
        const delay = new Promise<void>((resolve) => {
          retry = setTimeout(resolve, delayMs);
        });
        await Promise.race([delay, interrupted]);
        assertActive();
      }

      const result = await Promise.race([tryAcquire(rule), interrupted]);
      // The backend may resolve before a pending timeout or cancellation runs.
      assertActive();
      if (result?.allowed === true) return result;
      if (
        result?.allowed !== false ||
        !Number.isFinite(result.retryAfterMs) ||
        result.retryAfterMs <= 0
      ) {
        throw new TypeError("Invalid rateLimit.tryAcquire decision");
      }
      if (!delayMs) emitEvent("rateLimit:hit", { platform });
      return result;
    } finally {
      clearTimeout(deadline);
      clearTimeout(retry);
      this.pending.delete(cancel!);
    }
  }
}
