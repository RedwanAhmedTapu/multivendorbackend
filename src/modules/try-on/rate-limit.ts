// src/modules/try-on/rate-limit.ts
//
// Settings-driven fixed-window rate limiter for try-on endpoints. Unlike
// express-rate-limit (static limits configured at boot), the ceilings come
// from try_on.defaults.rateLimits so admins can tune them without a deploy.
// Backed by Redis INCR+EXPIRE when available, in-memory otherwise (single
// instance dev). Fails OPEN on store errors — credit balances still bound
// abuse; a Redis outage must not take down the storefront.

import type { NextFunction, Request, Response } from "express";
import type { AuthRequest } from "../../middlewares/auth.middleware.ts";

export interface RateLimitRule {
  name: string;
  max: number;
  windowMs: number;
}

export interface RateLimitStore {
  incr(key: string, windowMs: number): Promise<number>;
}

/** Redis fixed-window: INCR, set EXPIRE on first hit. */
export function redisRateLimitStore(redis: { incr(k: string): Promise<number>; pexpire(k: string, ms: number): Promise<unknown>; ttl(k: string): Promise<number> }): RateLimitStore {
  return {
    async incr(key, windowMs) {
      const n = await redis.incr(key);
      if (n === 1) await redis.pexpire(key, windowMs);
      return n;
    },
  };
}

/** In-memory fallback for tests / Redis-less dev. */
export function memoryRateLimitStore(now: () => number = Date.now): RateLimitStore & { _map: Map<string, { n: number; reset: number }> } {
  const map = new Map<string, { n: number; reset: number }>();
  return {
    _map: map,
    async incr(key, windowMs) {
      const t = now();
      const row = map.get(key);
      if (!row || row.reset <= t) {
        map.set(key, { n: 1, reset: t + windowMs });
        return 1;
      }
      row.n += 1;
      return row.n;
    },
  };
}

export function tryOnRateLimit(opts: {
  rule: (limits: import("./settings.service.ts").TryOnRateLimits) => { max: number; windowMs: number };
  keyPrefix: string;
  /** "user" keys on req.user.rawId, "ip" on req.ip, "both" enforces user AND ip. */
  scope: "user" | "ip" | "both";
  getLimits: () => Promise<import("./settings.service.ts").TryOnRateLimits>;
  store?: RateLimitStore;
}) {
  const memory = opts.store ?? memoryRateLimitStore();
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const limits = await opts.getLimits();
      const { max, windowMs } = opts.rule(limits);
      if (max <= 0) return next(); // 0 = unlimited
      const r = req as AuthRequest;
      const keys: string[] = [];
      if (opts.scope === "user" || opts.scope === "both") {
        const uid = r.user?.rawId ?? r.user?.id;
        if (uid) keys.push(`${opts.keyPrefix}:u:${uid}`);
      }
      if (opts.scope === "ip" || opts.scope === "both" || !keys.length) {
        keys.push(`${opts.keyPrefix}:ip:${req.ip ?? "unknown"}`);
      }
      for (const key of keys) {
        const n = await memory.incr(key, windowMs);
        res.setHeader?.("X-RateLimit-Limit", String(max));
        res.setHeader?.("X-RateLimit-Remaining", String(Math.max(0, max - n)));
        if (n > max) {
          res.status(429).json({ success: false, code: "RATE_LIMITED", message: "Too many requests. Please try again later." });
          return;
        }
      }
      next();
    } catch (err) {
      console.warn("[try-on] rate limiter error, allowing request:", (err as Error).message);
      next();
    }
  };
}
