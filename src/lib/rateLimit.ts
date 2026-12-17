import type { MiddlewareHandler } from 'hono';
import type { WorkerEnv } from '../env';

interface WindowEntry {
  count: number;
  resetAtMs: number;
}

const memoryWindows = new Map<string, WindowEntry>();

export class SlidingRateLimiter {
  constructor(private readonly kv?: KVNamespace) {}

  public async check(
    key: string,
    maxAttempts: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; attempts: number; retryAfterSeconds: number }> {
    const now = Date.now();
    const existing = await this.readEntry(key);

    if (!existing || existing.resetAtMs <= now) {
      return { allowed: true, attempts: 0, retryAfterSeconds: 0 };
    }

    if (existing.count >= maxAttempts) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000));
      return { allowed: false, attempts: existing.count, retryAfterSeconds };
    }

    return { allowed: true, attempts: existing.count, retryAfterSeconds: 0 };
  }

  public async hit(key: string, windowSeconds: number): Promise<number> {
    const now = Date.now();
    const existing = await this.readEntry(key);

    const next: WindowEntry =
      !existing || existing.resetAtMs <= now
        ? { count: 1, resetAtMs: now + windowSeconds * 1000 }
        : { count: existing.count + 1, resetAtMs: existing.resetAtMs };

    await this.writeEntry(key, next, windowSeconds);
    return next.count;
  }

  public async clear(key: string): Promise<void> {
    memoryWindows.delete(key);
    if (this.kv) {
      await this.kv.delete(key).catch(() => undefined);
    }
  }

  private async readEntry(key: string): Promise<WindowEntry | null> {
    if (this.kv) {
      const raw = await this.kv.get(key, 'json').catch(() => null);
      if (
        raw &&
        typeof raw === 'object' &&
        typeof (raw as WindowEntry).count === 'number' &&
        typeof (raw as WindowEntry).resetAtMs === 'number'
      ) {
        return raw as WindowEntry;
      }
      return null;
    }
    return memoryWindows.get(key) ?? null;
  }

  private async writeEntry(key: string, entry: WindowEntry, ttlSeconds: number): Promise<void> {
    if (this.kv) {
      await this.kv
        .put(key, JSON.stringify(entry), { expirationTtl: Math.max(60, ttlSeconds) })
        .catch(() => undefined);
      return;
    }
    memoryWindows.set(key, entry);
  }
}

export function rateLimitMiddleware(
  bucket: string,
  maxRequests: number,
  windowSeconds: number,
): MiddlewareHandler<{ Bindings: WorkerEnv }> {
  return async (c, next) => {
    const ip =
      c.req.header('CF-Connecting-IP') ??
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ??
      '127.0.0.1';

    // Keep distributed KV writes strictly for auth, OTP, webhooks, and financial writes
    // so authenticated admin dashboard reads stay well within Cloudflare KV's 1k/day Free limit.
    const limiter = new SlidingRateLimiter(
      bucket === 'admin-api' ? undefined : c.env.VENANCE_CACHE,
    );
    const key = `rl:${bucket}:${ip}`;
    const status = await limiter.check(key, maxRequests, windowSeconds);

    if (!status.allowed) {
      return c.json(
        {
          message: `Too many requests. Retry in ${status.retryAfterSeconds} seconds.`,
          retry_after_seconds: status.retryAfterSeconds,
        },
        429,
      );
    }

    await limiter.hit(key, windowSeconds);
    await next();
  };
}
