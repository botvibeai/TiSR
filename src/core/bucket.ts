import { clamp } from "./util";

export const MINUTE_MS = 60_000;

/** A two-sided token bucket: dollars and tokens, refilled every millisecond. */
export interface Bucket {
  usd: number;
  tokens: number;
  updatedAt: number;
}

export interface BucketLimits {
  usdPerMinute: number;
  tokensPerMinute: number;
}

/** A fresh bucket starts full, so the first call of a new agent is never blocked. */
export function fullBucket(limits: BucketLimits, now: number): Bucket {
  return {
    usd: Math.max(0, limits.usdPerMinute),
    tokens: Math.max(0, limits.tokensPerMinute),
    updatedAt: now,
  };
}

/** Add the credit for the time that passed, never above the cap. */
export function refillBucket(bucket: Bucket, limits: BucketLimits, now: number): Bucket {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  const usdCap = Math.max(0, limits.usdPerMinute);
  const tokenCap = Math.max(0, limits.tokensPerMinute);
  return {
    usd: clamp(bucket.usd + (elapsed * usdCap) / MINUTE_MS, 0, usdCap),
    tokens: clamp(bucket.tokens + (elapsed * tokenCap) / MINUTE_MS, 0, tokenCap),
    updatedAt: Math.max(bucket.updatedAt, now),
  };
}

/**
 * How long until the bucket can hold this call.
 * 0 = it fits now. -1 = one call is bigger than the whole minute, so no wait helps.
 */
export function bucketWaitMs(
  bucket: Bucket,
  limits: BucketLimits,
  needUsd: number,
  needTokens: number,
): number {
  const usdCap = Math.max(0, limits.usdPerMinute);
  const tokenCap = Math.max(0, limits.tokensPerMinute);
  const usdNeed = Math.max(0, needUsd);
  const tokenNeed = tokenCap > 0 ? Math.max(0, needTokens) : 0;

  if (usdNeed > usdCap) return -1;
  if (tokenNeed > tokenCap) return -1;

  const usdShort = Math.max(0, usdNeed - bucket.usd);
  const tokenShort = Math.max(0, tokenNeed - bucket.tokens);
  let wait = 0;
  if (usdShort > 0) {
    if (usdCap <= 0) return -1;
    wait = Math.max(wait, (usdShort * MINUTE_MS) / usdCap);
  }
  if (tokenShort > 0) {
    wait = Math.max(wait, (tokenShort * MINUTE_MS) / tokenCap);
  }
  return Math.ceil(wait);
}

/** Remove the credit for a reservation or a settled charge. */
export function takeBucket(bucket: Bucket, usd: number, tokens: number): Bucket {
  return {
    usd: Math.max(0, bucket.usd - Math.max(0, usd)),
    tokens: Math.max(0, bucket.tokens - Math.max(0, tokens)),
    updatedAt: bucket.updatedAt,
  };
}

/**
 * Give credit back on settle and release.
 * The refill timestamp stays put, so no unclaimed refill time is lost.
 */
export function adjustBucket(
  bucket: Bucket | undefined,
  usd: number,
  tokens: number,
  now: number,
): Bucket {
  const base = bucket ?? { usd: 0, tokens: 0, updatedAt: now };
  return {
    usd: Math.max(0, base.usd + usd),
    tokens: Math.max(0, base.tokens + tokens),
    updatedAt: base.updatedAt,
  };
}
