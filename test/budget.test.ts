import { describe, expect, it } from "vitest";
import {
  adjustBucket,
  bucketWaitMs,
  fullBucket,
  refillBucket,
  takeBucket,
  type BucketLimits,
} from "../src/core/bucket";
import { expectedTokens, expectedUsd, worstCaseUsd } from "../src/core/cost";
import type { Lane } from "../src/types";

const limits: BucketLimits = { usdPerMinute: 0.5, tokensPerMinute: 500_000 };
const T0 = 1_700_000_000_000;

const gpt5Mini: Lane = {
  id: "comet:gpt-5-mini",
  provider: "comet",
  model: "gpt-5-mini",
  transport: "direct",
  base_url: null,
  input_usd_per_mtok: 0.25,
  output_usd_per_mtok: 2,
  cached_input_usd_per_mtok: null,
  context_tokens: 400_000,
  max_output_tokens: 128_000,
  capabilities: ["tools", "json", "vision", "reasoning"],
  quality: 4,
  tier: "mid",
  free: 0,
  rpm_limit: null,
  enabled: 1,
  zdr: 0,
  price_note: null,
  updated_at: 0,
};

describe("one-minute bucket", () => {
  it("starts full so the first call of a new agent is not blocked", () => {
    const bucket = fullBucket(limits, T0);
    expect(bucketWaitMs(bucket, limits, 0.05, 9_000)).toBe(0);
  });

  it("refills at the configured rate", () => {
    const empty = { usd: 0, tokens: 0, updatedAt: T0 };
    const half = refillBucket(empty, limits, T0 + 30_000);
    expect(half.usd).toBeCloseTo(0.25, 8);
    expect(half.tokens).toBeCloseTo(250_000, 0);
  });

  it("never refills above the cap", () => {
    const later = refillBucket(fullBucket(limits, T0), limits, T0 + 10 * 60_000);
    expect(later.usd).toBeCloseTo(0.5, 8);
    expect(later.tokens).toBe(500_000);
  });

  it("reports the wait for the shortfall", () => {
    const empty = { usd: 0, tokens: 0, updatedAt: T0 };
    expect(bucketWaitMs(empty, limits, 0.25, 0)).toBe(30_000);
  });

  it("refuses a call that is bigger than the whole minute", () => {
    const bucket = fullBucket(limits, T0);
    expect(bucketWaitMs(bucket, limits, 0.51, 0)).toBe(-1);
    expect(bucketWaitMs(bucket, limits, 0.01, 500_001)).toBe(-1);
  });

  it("takes credit and keeps the refill timestamp on a refund", () => {
    const taken = takeBucket({ usd: 0.5, tokens: 10_000, updatedAt: T0 }, 0.2, 4_000);
    expect(taken.usd).toBeCloseTo(0.3, 8);
    expect(taken.tokens).toBe(6_000);

    const refunded = adjustBucket({ usd: 0.1, tokens: 0, updatedAt: T0 }, 0.2, 0, T0 + 30_000);
    expect(refunded.usd).toBeCloseTo(0.3, 8);
    expect(refunded.updatedAt).toBe(T0);
  });
});

describe("expected cost", () => {
  it("holds a share of the output cap, not twice the cap", () => {
    const expected = expectedUsd(gpt5Mini, 6_000, 8_192);
    expect(expected).toBeCloseTo(0.005596, 8);
    expect(expected).toBeLessThan(worstCaseUsd(gpt5Mini, 6_000, 8_192));
    expect(expectedTokens(gpt5Mini, 6_000, 8_192)).toBe(8_048);
  });

  it("lets the second call of a run through after a $0.01777 first call", () => {
    const bucket = { usd: 0.5 - 0.01777, tokens: 500_000 - 8_048, updatedAt: T0 };
    expect(bucketWaitMs(bucket, limits, expectedUsd(gpt5Mini, 6_000, 8_192), 8_048)).toBe(0);
  });
});
