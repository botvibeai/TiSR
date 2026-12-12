import type { Env, Lane } from "../types";

const CATALOG_KEY = "catalog:v2";
const CATALOG_TTL_SECONDS = 60;

export const DEFAULT_BASE_URLS: Record<string, string> = {
  apinex: "https://api.apinex.bond/v1",
  comet: "https://api.cometapi.com/v1",
  aiml: "https://api.aimlapi.com/v1",
};

interface LaneRow extends Omit<Lane, "capabilities"> {
  capabilities: string;
}

export async function loadLanes(env: Env): Promise<Lane[]> {
  const cached = await env.CACHE.get(CATALOG_KEY, "json");
  if (Array.isArray(cached)) return cached as Lane[];

  const { results } = await env.DB.prepare(
    "SELECT * FROM lanes WHERE enabled = 1 ORDER BY quality ASC, input_usd_per_mtok ASC",
  ).all<LaneRow>();

  const lanes: Lane[] = (results ?? []).map((row) => ({
    ...row,
    capabilities: parseCapabilities(row.capabilities),
  }));

  await env.CACHE.put(CATALOG_KEY, JSON.stringify(lanes), {
    expirationTtl: CATALOG_TTL_SECONDS,
  });
  return lanes;
}

export async function invalidateCatalog(env: Env): Promise<void> {
  await env.CACHE.delete(CATALOG_KEY);
}

export function parseCapabilities(value: string | string[] | null | undefined): string[] {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function laneAlias(lane: Pick<Lane, "id" | "provider" | "model" | "transport">): string {
  if (lane.transport === "gateway" && lane.provider === "workers-ai") {
    return `cf/${lane.model.replace(/^@cf\//, "")}`;
  }
  if (lane.transport === "gateway") return `${lane.provider}/${lane.model}`;
  return `${lane.provider}/${lane.model}`;
}

export function providerKey(env: Env, provider: string): string | undefined {
  switch (provider) {
    case "apinex":
      return env.APINEX_API_KEY;
    case "comet":
      return env.COMETAPI_API_KEY;
    case "aiml":
      return env.AIMLAPI_API_KEY;
    case "openai":
      return env.OPENAI_API_KEY;
    case "anthropic":
      return env.ANTHROPIC_API_KEY;
    case "google-ai-studio":
      return env.GOOGLE_AI_STUDIO_API_KEY;
    case "openrouter":
      return env.OPENROUTER_API_KEY;
    default:
      return undefined;
  }
}

export function laneUsable(env: Env, lane: Lane): boolean {
  if (lane.transport === "gateway") return Boolean(env.AI_GATEWAY_TOKEN);
  return Boolean(providerKey(env, lane.provider));
}

export function isPriced(lane: Lane): boolean {
  return lane.free === 1 || lane.input_usd_per_mtok > 0 || lane.output_usd_per_mtok > 0;
}
