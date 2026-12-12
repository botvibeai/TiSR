import type { Lane } from "../types";

const CHARS_PER_TOKEN = 4;
const TOKEN_BUFFER = 1.1;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil((text.length / CHARS_PER_TOKEN) * TOKEN_BUFFER));
}

export function estimateInputTokens(messages: unknown[], tools?: unknown): number {
  const text = JSON.stringify(messages ?? []);
  const toolText = tools ? JSON.stringify(tools) : "";
  const messageOverhead = Array.isArray(messages) ? messages.length * 4 : 0;
  return Math.max(1, estimateTokens(text + toolText) + messageOverhead);
}

export function priceFor(
  lane: Pick<Lane, "input_usd_per_mtok" | "output_usd_per_mtok" | "cached_input_usd_per_mtok">,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
): number {
  const cached = Math.max(0, Math.min(cachedInputTokens, inputTokens));
  const uncached = Math.max(0, inputTokens - cached);
  const cachedPrice = lane.cached_input_usd_per_mtok ?? lane.input_usd_per_mtok;
  return (
    (uncached * lane.input_usd_per_mtok +
      cached * cachedPrice +
      Math.max(0, outputTokens) * lane.output_usd_per_mtok) /
    1_000_000
  );
}

export function reasoningMultiplier(lane: Pick<Lane, "capabilities">): number {
  return lane.capabilities.includes("reasoning") ? 2 : 1;
}

export function worstCaseUsd(
  lane: Pick<Lane, "input_usd_per_mtok" | "output_usd_per_mtok" | "cached_input_usd_per_mtok" | "capabilities">,
  inputTokens: number,
  maxOutputTokens: number,
): number {
  return priceFor(lane, inputTokens, maxOutputTokens * reasoningMultiplier(lane));
}

// A reserve is a guess, not the worst case. Most turns use a small part of the
// output cap, so a worst-case hold blocks the next call for no reason.
const EXPECTED_OUTPUT_SHARE = 0.2;
const EXPECTED_OUTPUT_REASONING_SHARE = 0.25;

export function expectedOutputTokens(
  lane: Pick<Lane, "capabilities">,
  maxOutputTokens: number,
): number {
  const cap = Math.max(1, maxOutputTokens);
  const share = lane.capabilities.includes("reasoning")
    ? EXPECTED_OUTPUT_REASONING_SHARE
    : EXPECTED_OUTPUT_SHARE;
  return Math.max(64, Math.min(cap, Math.round(cap * share)));
}

export function expectedUsd(
  lane: Pick<Lane, "input_usd_per_mtok" | "output_usd_per_mtok" | "cached_input_usd_per_mtok" | "capabilities">,
  inputTokens: number,
  maxOutputTokens: number,
): number {
  return priceFor(lane, inputTokens, expectedOutputTokens(lane, maxOutputTokens));
}

export function expectedTokens(
  lane: Pick<Lane, "capabilities">,
  inputTokens: number,
  maxOutputTokens: number,
): number {
  return Math.max(0, inputTokens) + expectedOutputTokens(lane, maxOutputTokens);
}

export function actualCostUsd(
  lane: Pick<Lane, "input_usd_per_mtok" | "output_usd_per_mtok" | "cached_input_usd_per_mtok">,
  usage: Usage,
): number {
  return priceFor(lane, usage.inputTokens, usage.outputTokens + usage.reasoningTokens, usage.cachedInputTokens);
}

export function switchPenaltyUsd(
  lane: Pick<Lane, "input_usd_per_mtok">,
  prefixTokens: number,
): number {
  // A cold provider re-reads the whole prefix at the normal input rate.
  // We charge half of that as a switching penalty, a deliberately conservative estimate.
  return (Math.max(0, prefixTokens) * lane.input_usd_per_mtok * 0.5) / 1_000_000;
}

export function readUsage(payload: unknown, fallbackInputTokens: number): Usage {
  const root = (payload ?? {}) as Record<string, unknown>;
  const usage = (root.usage ?? {}) as Record<string, unknown>;
  const details = (usage.completion_tokens_details ?? {}) as Record<string, unknown>;
  const promptDetails = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const input = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : fallbackInputTokens;
  const output = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
  const cached = typeof promptDetails.cached_tokens === "number" ? promptDetails.cached_tokens : 0;
  const reasoning = typeof details.reasoning_tokens === "number" ? details.reasoning_tokens : 0;
  return {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
    reasoningTokens: reasoning,
  };
}
