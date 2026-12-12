import type { AuthContext, Env, Lane } from "../types";
import { DEFAULT_BASE_URLS, providerKey } from "./catalog";
import { RouterError } from "./errors";

export interface ErrorClass {
  retryable: boolean;
  cooldownMs: number;
  code: string;
}

export async function dispatch(
  env: Env,
  lane: Lane,
  body: Record<string, unknown>,
  requestId: string,
  auth: AuthContext,
): Promise<Response> {
  const payload: Record<string, unknown> = { ...body };
  payload.model = lane.transport === "gateway"
    ? (lane.provider === "workers-ai" ? `workers-ai/${lane.model}` : `${lane.provider}/${lane.model}`)
    : lane.model;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: payload.stream ? "text/event-stream" : "application/json",
    "user-agent": env.TISR_USER_AGENT ?? "TiSR/0.1",
  };

  let url: string;
  if (lane.transport === "gateway") {
    if (!env.AI_GATEWAY_TOKEN) {
      throw new RouterError(503, "gateway_token_missing", "AI_GATEWAY_TOKEN is not set.");
    }
    url = `https://gateway.ai.cloudflare.com/v1/${env.CF_ACCOUNT_ID}/${env.AI_GATEWAY_ID}/compat/chat/completions`;
    headers["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_TOKEN}`;
    headers["cf-aig-skip-cache"] = "true";
    headers["cf-aig-metadata"] = JSON.stringify({
      tenant_id: auth.tenantId,
      agent_id: auth.agentId,
      request_id: requestId,
      lane: lane.id,
    });
    const key = providerKey(env, lane.provider);
    if (key) headers.authorization = `Bearer ${key}`;
  } else {
    const key = providerKey(env, lane.provider);
    if (!key) {
      throw new RouterError(503, "provider_key_missing", `No API key is set for provider ${lane.provider}.`);
    }
    const base = lane.base_url ?? DEFAULT_BASE_URLS[lane.provider];
    if (!base) {
      throw new RouterError(503, "provider_base_missing", `No base URL is set for provider ${lane.provider}.`);
    }
    url = `${base.replace(/\/$/, "")}/chat/completions`;
    headers.authorization = `Bearer ${key}`;
  }

  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
}

export function classifyError(status: number, text: string): ErrorClass {
  if (status === 401) return { retryable: false, cooldownMs: 600_000, code: "provider_auth" };
  if (status === 402) return { retryable: false, cooldownMs: 1_800_000, code: "provider_quota" };
  if (status === 403) return { retryable: true, cooldownMs: 600_000, code: "provider_blocked" };
  if (status === 429) return { retryable: true, cooldownMs: 60_000, code: "rate_limited" };
  if (status === 400 || status === 404 || status === 422) {
    return { retryable: false, cooldownMs: 0, code: "provider_bad_request" };
  }
  if (status >= 500) return { retryable: true, cooldownMs: 30_000, code: "provider_5xx" };
  if (/connect timeout|please try again later/i.test(text)) {
    return { retryable: true, cooldownMs: 30_000, code: "provider_timeout" };
  }
  return { retryable: true, cooldownMs: 30_000, code: "provider_error" };
}

export function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}
