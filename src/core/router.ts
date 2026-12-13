import type { Lane } from "../types";
import { laneAlias, isPriced } from "./catalog";
import { estimateInputTokens, switchPenaltyUsd, worstCaseUsd } from "./cost";
import { RouterError } from "./errors";
import { clamp } from "./util";

export const VIRTUAL_MODELS = ["tisr/auto", "tisr/cheap", "tisr/frontier"] as const;
export const MAX_QUALITY = 4;

export interface RouteRequest {
  virtualModel: string;
  messages: unknown[];
  tools?: unknown[];
  responseFormat?: unknown;
  maxOutputTokens: number;
  lastLaneId?: string;
  prefixTokens: number;
  turns: number;
  dataClass?: string;
}

export interface RouteDecision {
  lane: Lane;
  candidates: Lane[];
  /** The priciest lane that could serve this request. Used for the savings baseline. */
  baselineLane: Lane;
  requiredQuality: number;
  inputTokens: number;
  maxOutputTokens: number;
  reserveUsd: number;
  reason: string;
}

export function chooseLane(lanes: Lane[], request: RouteRequest): RouteDecision {
  const virtualModel = request.virtualModel.trim();
  if (virtualModel === "auto" || (virtualModel.endsWith("/auto") && !virtualModel.startsWith("tisr/"))) {
    throw new RouterError(
      400,
      "auto_model_blocked",
      "Auto-priced router models are blocked. Choose a specific model or use tisr/auto.",
    );
  }

  const inputTokens = estimateInputTokens(request.messages, request.tools);
  const maxOutputTokens = Math.max(1, request.maxOutputTokens);
  const requiredCaps = requiredCapabilities(request);
  const sensitive = request.dataClass === "sensitive";
  const pool = lanes.filter((lane) => lane.enabled === 1 && isPriced(lane));

  if (!pool.length) {
    throw new RouterError(503, "no_lanes", "No enabled and priced lanes are available.");
  }

  const isVirtual = (VIRTUAL_MODELS as readonly string[]).includes(virtualModel);
  if (!isVirtual) {
    const match = pool.find((lane) => lane.id === virtualModel || laneAlias(lane) === virtualModel);
    if (!match) {
      throw new RouterError(404, "model_not_found", `Unknown model: ${virtualModel}`);
    }
    assertCanServe(match, inputTokens, maxOutputTokens, requiredCaps, sensitive);
    return {
      lane: match,
      candidates: [match],
      baselineLane: match,
      requiredQuality: match.quality,
      inputTokens,
      maxOutputTokens,
      reserveUsd: worstCaseUsd(match, inputTokens, maxOutputTokens),
      reason: JSON.stringify({ mode: "explicit", lane: match.id, inputTokens, maxOutputTokens }),
    };
  }

  const requiredQuality = virtualModel === "tisr/cheap"
    ? 1
    : virtualModel === "tisr/frontier"
      ? MAX_QUALITY
      : complexityScore({
          text: lastUserText(request.messages),
          tools: request.tools,
          maxOutputTokens,
          turns: request.turns,
          inputTokens,
        });

  let filtered = pool.filter((lane) =>
    lane.quality >= requiredQuality &&
    canServe(lane, inputTokens, maxOutputTokens, requiredCaps, sensitive),
  );

  if (!filtered.length) {
    filtered = pool.filter((lane) =>
      canServe(lane, inputTokens, maxOutputTokens, requiredCaps, sensitive),
    );
  }
  if (!filtered.length) {
    throw new RouterError(
      503,
      "no_lane_can_serve",
      sensitive
        ? "No lane is marked ZDR for sensitive data. Add a ZDR lane or remove the sensitive data-class header."
        : "No lane supports this request. Check tools, vision, context length or max tokens.",
      { inputTokens, maxOutputTokens, requiredCaps, sensitive },
    );
  }

  const scored = filtered
    .map((lane) => {
      const cost = worstCaseUsd(lane, inputTokens, maxOutputTokens);
      const switched = Boolean(request.lastLaneId && request.lastLaneId !== lane.id);
      const penalty = switched
        ? switchPenaltyUsd(lane, request.prefixTokens || inputTokens)
        : 0;
      const qualityBias = (MAX_QUALITY - lane.quality) * 1e-12;
      return { lane, cost, penalty, score: cost + penalty + qualityBias };
    })
    .sort((a, b) => a.score - b.score || b.lane.quality - a.lane.quality);

  const candidates = scored.slice(0, 3).map((item) => item.lane);
  const reserveUsd = Math.max(...candidates.map((lane) => worstCaseUsd(lane, inputTokens, maxOutputTokens)));
  const best = scored[0];

  // Savings are measured against the priciest lane that could serve the request,
  // so a cheap pick shows what the same work would cost without routing.
  const baselineLane = filtered
    .map((lane) => ({ lane, cost: worstCaseUsd(lane, inputTokens, maxOutputTokens) }))
    .reduce((priciest, other) => (other.cost > priciest.cost ? other : priciest))
    .lane;

  return {
    lane: best.lane,
    candidates,
    baselineLane,
    requiredQuality,
    inputTokens,
    maxOutputTokens,
    reserveUsd,
    reason: JSON.stringify({
      mode: virtualModel,
      requiredQuality,
      inputTokens,
      maxOutputTokens,
      estimatedCostUsd: best.cost,
      switchPenaltyUsd: best.penalty,
      switched: Boolean(request.lastLaneId && request.lastLaneId !== best.lane.id),
      baselineLane: baselineLane.id,
      candidates: candidates.map((lane) => lane.id),
    }),
  };
}

export function requiredCapabilities(request: Pick<RouteRequest, "messages" | "tools" | "responseFormat">): string[] {
  const caps = new Set<string>();
  if (Array.isArray(request.tools) && request.tools.length > 0) caps.add("tools");
  const format = request.responseFormat as Record<string, unknown> | undefined;
  if (format && (format.type === "json_schema" || format.type === "json_object")) caps.add("json");
  if (hasVision(request.messages)) caps.add("vision");
  return [...caps];
}

export function hasVision(messages: unknown[]): boolean {
  for (const message of messages) {
    const content = (message as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const type = (part as { type?: unknown })?.type;
      if (type === "image_url" || type === "input_image" || type === "image") return true;
    }
  }
  return false;
}

export function lastUserText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: string; content?: unknown };
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .map((part) => {
          const value = part as { text?: unknown };
          return typeof value.text === "string" ? value.text : "";
        })
        .join(" ");
    }
  }
  return "";
}

export function complexityScore(input: {
  text: string;
  tools?: unknown[];
  maxOutputTokens: number;
  turns: number;
  inputTokens: number;
}): number {
  let quality = 1;
  if (input.inputTokens > 8_000) quality += 1;
  if (input.inputTokens > 30_000) quality += 1;
  if (Array.isArray(input.tools) && input.tools.length > 0) quality += 1;
  if (input.maxOutputTokens > 2_000) quality += 1;
  if (input.turns > 6) quality += 1;
  if (/\b(code|debug|refactor|architect|analy[sz]e|prove|plan|review|test|migrate|security|optimi[sz]e)\b/i.test(input.text)) {
    quality += 1;
  }
  return clamp(quality, 1, MAX_QUALITY);
}

function canServe(
  lane: Lane,
  inputTokens: number,
  maxOutputTokens: number,
  requiredCaps: string[],
  sensitive: boolean,
): boolean {
  if (inputTokens + maxOutputTokens > lane.context_tokens) return false;
  if (maxOutputTokens > lane.max_output_tokens) return false;
  if (sensitive && lane.zdr !== 1) return false;
  return requiredCaps.every((cap) => lane.capabilities.includes(cap));
}

function assertCanServe(
  lane: Lane,
  inputTokens: number,
  maxOutputTokens: number,
  requiredCaps: string[],
  sensitive: boolean,
): void {
  if (sensitive && lane.zdr !== 1) {
    throw new RouterError(403, "zdr_required", `Lane ${lane.id} is not marked for sensitive data.`);
  }
  const missing = requiredCaps.filter((cap) => !lane.capabilities.includes(cap));
  if (missing.length) {
    throw new RouterError(400, "lane_capability_mismatch", `Lane ${lane.id} does not support: ${missing.join(", ")}.`);
  }
  if (maxOutputTokens > lane.max_output_tokens) {
    throw new RouterError(400, "max_tokens_too_high", `Lane ${lane.id} allows at most ${lane.max_output_tokens} output tokens.`);
  }
  if (inputTokens + maxOutputTokens > lane.context_tokens) {
    throw new RouterError(400, "context_too_long", `Lane ${lane.id} has a ${lane.context_tokens} token context window.`);
  }
}
