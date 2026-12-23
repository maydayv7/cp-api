import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configure, resetConfig } from "../src/config";
import { Health } from "../src/unified/health";
import {
  getPlatformHttpClient,
  resetPlatformHttpClients,
} from "../src/utils/platformHttpClient";
import { RateLimitError } from "../src/utils/rateLimiter";
import { SharedRateLimiter } from "../src/utils/sharedRateLimiter";

describe("shared rate limiting", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    resetPlatformHttpClients();
    resetConfig();
    vi.useRealTimers();
  });

  it("rechecks the quota after each denial instead of assuming a reservation", async () => {
    const tryAcquire = vi
      .fn()
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 10 })
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 15 })
      .mockResolvedValue({ allowed: true });
    const limiter = new SharedRateLimiter({
      platform: "atcoder",
      requestsPerSecond: 1,
      tryAcquire,
    });
    const request = limiter.acquire();
    await vi.advanceTimersByTimeAsync(24);
    expect(tryAcquire).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await request;
    expect(tryAcquire).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never bypasses storage errors and only skips a valid denial in skip mode", async () => {
    const tryAcquire = vi
      .fn()
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 40 })
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: -1 })
      .mockRejectedValue(new Error("offline"));
    const limiter = new SharedRateLimiter({
      platform: "codechef",
      requestsPerSecond: 1,
      onRateLimit: "skip",
      tryAcquire,
    });
    await expect(limiter.acquire()).resolves.toBeUndefined();
    await expect(limiter.acquire()).rejects.toThrow(TypeError);
    await expect(limiter.acquire()).rejects.toThrow("offline");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds slow checks and refuses to queue beyond the deadline", async () => {
    const tryAcquire = vi
      .fn()
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 50 })
      .mockImplementation(() => new Promise(() => {}));
    const limiter = new SharedRateLimiter({
      platform: "codeforces",
      requestsPerSecond: 1,
      maxWaitMs: 50,
      tryAcquire,
    });
    const denied = limiter.acquire();
    await expect(denied).rejects.toBeInstanceOf(RateLimitError);
    await expect(denied).rejects.toMatchObject({ retryAfterMs: 50 });
    const timeout = expect(limiter.acquire()).rejects.toMatchObject({
      waitedMs: 50,
    });
    await vi.advanceTimersByTimeAsync(50);
    await timeout;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a late grant even if the deadline timer has not run yet", async () => {
    const limiter = new SharedRateLimiter({
      platform: "codeforces",
      requestsPerSecond: 1,
      maxWaitMs: 10,
      tryAcquire: async () => {
        vi.setSystemTime(Date.now() + 20);
        return { allowed: true };
      },
    });

    await expect(limiter.acquire()).rejects.toMatchObject({ waitedMs: 20 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks once without queuing when maxWaitMs is zero", async () => {
    const tryAcquire = vi
      .fn()
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValue({ allowed: false, retryAfterMs: 10 });
    const limiter = new SharedRateLimiter({
      platform: "atcoder",
      requestsPerSecond: 1,
      maxWaitMs: 0,
      tryAcquire,
    });

    await limiter.acquire();
    await expect(limiter.acquire()).rejects.toMatchObject({ retryAfterMs: 10 });
    expect(tryAcquire).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a backend exception as a failed check even if it carries a retry delay", async () => {
    configure({
      rateLimit: {
        tryAcquire: async () => {
          throw new RateLimitError("Store unavailable", 0, 100);
        },
      },
    });

    await expect(new Health().check("ATCODER")).resolves.toMatchObject([
      { skipped: "limiter-error" },
    ]);
  });

  it("reports an unresponsive quota backend separately from an explicit denial", async () => {
    configure({
      rateLimit: { tryAcquire: () => new Promise(() => {}), maxWaitMs: 20 },
    });
    const probe = new Health().check("CODEFORCES");
    await vi.advanceTimersByTimeAsync(20);
    await expect(probe).resolves.toMatchObject([{ skipped: "limiter-error" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a pending health check when the client registry is reset", async () => {
    configure({
      rateLimit: { tryAcquire: () => new Promise(() => {}) },
    });
    const probe = new Health().check("ATCODER");
    resetPlatformHttpClients();
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
    await expect(probe).resolves.toMatchObject([
      { skipped: "limiter-error", latencyMs: 0 },
    ]);
  });

  it("cancels queued calls when the client registry is reset", async () => {
    const tryAcquire = vi
      .fn()
      .mockResolvedValue({ allowed: false, retryAfterMs: 100 });
    configure({ rateLimit: { tryAcquire } });
    const request = getPlatformHttpClient("leetcode").get("http://127.0.0.1/");
    const rejection = expect(request).rejects.toThrow("destroyed");
    await vi.advanceTimersByTimeAsync(1);
    resetPlatformHttpClients();
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
    expect(tryAcquire).toHaveBeenCalledOnce();
  });

  it("discards a pending grant when the limiter is destroyed", async () => {
    const limiter = new SharedRateLimiter({
      platform: "codechef",
      requestsPerSecond: 1,
      tryAcquire: async () => ({ allowed: true }),
    });
    const request = limiter.acquire();
    limiter.destroy();

    await expect(request).rejects.toThrow("destroyed");
    expect(vi.getTimerCount()).toBe(0);
  });
});
