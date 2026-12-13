import { describe, expect, it } from "vitest";
import { chooseLane, entropyScore } from "../src/core/router";
import type { Lane } from "../src/types";

const base: Lane = {
  id: "mid:one",
  provider: "mid",
  model: "one",
  transport: "direct",
  base_url: null,
  input_usd_per_mtok: 0.25,
  output_usd_per_mtok: 2,
  cached_input_usd_per_mtok: null,
  context_tokens: 400_000,
  max_output_tokens: 128_000,
  capabilities: ["tools", "json"],
  quality: 3,
  tier: "mid",
  free: 0,
  rpm_limit: null,
  enabled: 1,
  zdr: 0,
  price_note: null,
  updated_at: 0,
};

const free: Lane = {
  ...base,
  id: "free:one",
  provider: "free",
  input_usd_per_mtok: 0,
  output_usd_per_mtok: 0,
  free: 1,
  quality: 1,
};

const frontier: Lane = {
  ...base,
  id: "frontier:one",
  provider: "frontier",
  input_usd_per_mtok: 2,
  output_usd_per_mtok: 10,
  quality: 4,
};

const noTools: Lane = {
  ...base,
  id: "notools:one",
  provider: "notools",
  capabilities: ["json"],
  quality: 4,
};

const request = {
  virtualModel: "tisr/auto",
  messages: [{ role: "user", content: "hello" }],
  maxOutputTokens: 100,
  prefixTokens: 0,
};

describe("lane selection", () => {
  it("picks a free lane for a cheap request", () => {
    const decision = chooseLane([free, base], { ...request, virtualModel: "tisr/cheap" });
    expect(decision.lane.id).toBe("free:one");
  });

  it("skips lanes that cannot call tools", () => {
    const decision = chooseLane([noTools, base], {
      ...request,
      virtualModel: "tisr/cheap",
      tools: [{ type: "function", function: { name: "lookup" } }],
    });
    expect(decision.lane.id).toBe("mid:one");
  });

  it("respects the frontier quality floor", () => {
    const decision = chooseLane([free, base, frontier], { ...request, virtualModel: "tisr/frontier" });
    expect(decision.lane.id).toBe("frontier:one");
  });

  it("accepts an explicit lane id", () => {
    const decision = chooseLane([free, base], { ...request, virtualModel: "mid:one" });
    expect(decision.lane.id).toBe("mid:one");
  });

  it("blocks auto-priced router models", () => {
    expect(() => chooseLane([free, base], { ...request, virtualModel: "comet/auto" }))
      .toThrowError(/auto-priced/i);
  });

  it("fails closed for sensitive data without a ZDR lane", () => {
    expect(() => chooseLane([free, base], { ...request, dataClass: "sensitive" }))
      .toThrowError(/sensitive/i);
  });

  it("keeps a warm lane when a switch would re-read a long prefix", () => {
    const warm: Lane = { ...base, id: "warm:one", provider: "warm", input_usd_per_mtok: 0.5, output_usd_per_mtok: 1, quality: 2 };
    const cold: Lane = { ...base, id: "cold:one", provider: "cold", input_usd_per_mtok: 0.4, output_usd_per_mtok: 0.1, quality: 2 };
    const decision = chooseLane([warm, cold], {
      ...request,
      virtualModel: "tisr/cheap",
      lastLaneId: "warm:one",
      prefixTokens: 200_000,
    });
    expect(decision.lane.id).toBe("warm:one");
  });

  it("keeps the prefix lane when the saving is smaller than the cache loss", () => {
    const warm: Lane = { ...base, id: "warm:two", provider: "warm", input_usd_per_mtok: 0.09, output_usd_per_mtok: 0.19, quality: 2 };
    const cold: Lane = { ...base, id: "cold:two", provider: "cold", input_usd_per_mtok: 0.089, output_usd_per_mtok: 0.178, quality: 2 };
    const prefixRequest = {
      ...request,
      messages: [{ role: "system", content: "x".repeat(400) }, { role: "user", content: "go" }],
      maxOutputTokens: 100,
      prefixTokens: 200,
    };
    expect(chooseLane([cold, warm], prefixRequest).lane.id).toBe("cold:two");
    expect(chooseLane([cold, warm], { ...prefixRequest, lastLaneId: "warm:two" }).lane.id).toBe("warm:two");
  });

  it("uses a large-context lane when the prompt does not fit", () => {
    const small: Lane = { ...base, id: "small:one", context_tokens: 10_000 };
    const decision = chooseLane([small, frontier], {
      ...request,
      virtualModel: "tisr/frontier",
      messages: [{ role: "user", content: "x".repeat(80_000) }],
    });
    expect(decision.lane.id).toBe("frontier:one");
  });
});

const variedText = [
  "Refactor the budget ledger so every reservation is settled in the same transaction that writes the request row.",
  "The current code releases the hold on one path and settles it on another, which leaves a window where a parallel call can pass the cap.",
  "Walk through charge, topUp, settle and applyDelta, then move the tenant and global writes into a single durable object call.",
  "Keep the public functions the same so the routes do not change, document the new ordering, and add a regression test for the parallel path.",
].join(" ");

describe("entropy routing", () => {
  const freeTwo: Lane = {
    ...base,
    id: "free:two",
    provider: "free",
    input_usd_per_mtok: 0,
    output_usd_per_mtok: 0,
    free: 1,
    quality: 2,
  };

  it("gives a short prompt the lowest tier", () => {
    expect(entropyScore("Say pong").tier).toBe(1);
  });

  it("scores a repetitive prompt below a varied one", () => {
    const repeated = entropyScore(Array(20).fill("retry the call").join(" "));
    const varied = entropyScore(variedText);
    expect(repeated.tier).toBe(1);
    expect(varied.bits).toBeGreaterThan(repeated.bits);
    expect(varied.tier).toBeGreaterThanOrEqual(3);
  });

  it("keeps a free quality-2 lane when a quality-4 lane can serve", () => {
    const decision = chooseLane([freeTwo, frontier], {
      ...request,
      messages: [{ role: "user", content: variedText }],
      maxOutputTokens: 600,
    });
    expect(decision.candidates.map((lane) => lane.id)).toContain("free:two");
    expect(decision.lane.id).toBe("free:two");
  });
});
