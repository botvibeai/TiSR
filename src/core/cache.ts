import type { Env } from "../types";
import { sha256Hex } from "./util";

export interface CachedResponse {
  response: unknown;
  laneId: string;
  costUsd: number;
  /** Output tokens of the first response. Used to price the baseline on a hit. */
  outputTokens?: number;
  createdAt: number;
}

export async function exactCacheKey(input: unknown): Promise<string> {
  return `exact:${await sha256Hex(JSON.stringify(input))}`;
}

export async function readExactCache(env: Env, key: string): Promise<CachedResponse | null> {
  return env.CACHE.get<CachedResponse>(key, "json");
}

export async function writeExactCache(env: Env, key: string, entry: CachedResponse): Promise<void> {
  const ttl = Math.max(60, Number(env.CACHE_TTL_SECONDS) || 3600);
  await env.CACHE.put(key, JSON.stringify(entry), { expirationTtl: ttl });
}
