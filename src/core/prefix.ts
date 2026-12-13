import type { Env } from "../types";
import { estimateInputTokens } from "./cost";
import { sha256Hex } from "./util";

const PREFIX_LANE_PREFIX = "prefix-lane:";
const PREFIX_LANE_TTL_SECONDS = 3600;

export interface PrefixInfo {
  /** sha256 of the leading system messages and the tools. */
  hash: string;
  /** Estimated tokens in that block. */
  tokens: number;
}

/**
 * The part of a prompt that providers cache: the leading system messages plus the
 * tool list. It is the same for every turn of an agent, so a warm lane keeps the
 * provider cache. Anything that changes it, such as a memory block at the top,
 * throws the cache away.
 */
export async function prefixInfo(
  messages: ReadonlyArray<Record<string, unknown>>,
  tools?: unknown,
): Promise<PrefixInfo> {
  const head: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role !== "system") break;
    head.push(message);
  }
  return {
    hash: await sha256Hex(JSON.stringify({ system: head, tools: tools ?? null })),
    tokens: estimateInputTokens(head, tools),
  };
}

export async function readPrefixLane(env: Env, hash: string): Promise<string | null> {
  return env.CACHE.get(PREFIX_LANE_PREFIX + hash);
}

export async function writePrefixLane(env: Env, hash: string, laneId: string): Promise<void> {
  await env.CACHE.put(PREFIX_LANE_PREFIX + hash, laneId, {
    expirationTtl: PREFIX_LANE_TTL_SECONDS,
  });
}
