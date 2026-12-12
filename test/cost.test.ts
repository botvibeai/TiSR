import { describe, expect, it } from "vitest";
import {
  actualCostUsd,
  estimateInputTokens,
  priceFor,
  switchPenaltyUsd,
  worstCaseUsd,
} from "../src/core/cost";

const lane = {
  input_usd_per_mtok: 1,
  output_usd_per_mtok: 2,
  cached_input_usd_per_mtok: 0.1,
  capabilities: ["reasoning"],
};

describe("cost math", () => {
  it("prices input and output per million tokens", () => {
    expect(priceFor(lane, 1_000_000, 1_000_000)).toBeCloseTo(3);
  });

  it("uses the cached input price", () => {
    expect(priceFor(lane, 1_000_000, 0, 1_000_000)).toBeCloseTo(0.1);
  });

  it("doubles the worst-case output for reasoning lanes", () => {
    expect(worstCaseUsd(lane, 0, 1_000_000)).toBeCloseTo(4);
  });

  it("counts reasoning tokens in the actual cost", () => {
    expect(actualCostUsd(
      { input_usd_per_mtok: 0, output_usd_per_mtok: 1, cached_input_usd_per_mtok: null },
      { inputTokens: 0, outputTokens: 10, cachedInputTokens: 0, reasoningTokens: 5 },
    )).toBeCloseTo(0.000015);
  });

  it("penalizes a model switch for a long prefix", () => {
    expect(switchPenaltyUsd({ input_usd_per_mtok: 1 }, 100_000)).toBeCloseTo(0.05);
  });

  it("estimates at least one input token", () => {
    expect(estimateInputTokens([{ role: "user", content: "hi" }])).toBeGreaterThan(0);
  });
});
