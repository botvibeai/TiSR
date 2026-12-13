import type { AuthContext, Caps, Env, Policy } from "../types";
import { RouterError } from "./errors";
import { constantTimeEqual, parseJson, randomToken, sha256Hex, slugify } from "./util";

interface AuthRow {
  key_id: string;
  tenant_id: string;
  tenant_name: string;
  tenant_policy: string;
  agent_id: string;
  agent_name: string;
  agent_policy: string;
  agent_disabled: number;
}

export async function authenticate(env: Env, header: string | undefined): Promise<AuthContext | null> {
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (!token.startsWith("tisr_")) return null;
  const keyHash = await sha256Hex(token);

  const row = await env.DB.prepare(
    `SELECT k.id AS key_id, k.tenant_id, t.name AS tenant_name, t.policy_json AS tenant_policy,
            k.agent_id, a.name AS agent_name, a.policy_json AS agent_policy, a.disabled AS agent_disabled
     FROM api_keys k
     JOIN tenants t ON t.id = k.tenant_id
     JOIN agents a ON a.id = k.agent_id
     WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
  )
    .bind(keyHash)
    .first<AuthRow>();

  if (!row || row.agent_disabled === 1) return null;

  return {
    keyId: row.key_id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    agentId: row.agent_id,
    agentName: row.agent_name,
    tenantPolicy: parseJson<Policy>(row.tenant_policy, {}),
    agentPolicy: parseJson<Policy>(row.agent_policy, {}),
  };
}

export function resolveCaps(env: Env, auth: AuthContext): Caps {
  const policyCaps = { ...(auth.tenantPolicy.caps ?? {}), ...(auth.agentPolicy.caps ?? {}) };
  return {
    requestUsd: nonNegative(policyCaps.requestUsd, env.DEFAULT_REQUEST_USD),
    taskUsd: nonNegative(policyCaps.taskUsd, env.DEFAULT_TASK_USD),
    agentDayUsd: nonNegative(policyCaps.agentDayUsd, env.DEFAULT_AGENT_DAY_USD),
    tenantDayUsd: nonNegative(policyCaps.tenantDayUsd, env.DEFAULT_TENANT_DAY_USD),
    globalDayUsd: nonNegative(policyCaps.globalDayUsd, env.DEFAULT_GLOBAL_DAY_USD),
    agentMinuteUsd: nonNegative(policyCaps.agentMinuteUsd, env.DEFAULT_AGENT_MINUTE_USD),
    agentMinuteTokens: Math.max(0, Math.floor(nonNegative(policyCaps.agentMinuteTokens, env.DEFAULT_AGENT_MINUTE_TOKENS ?? "500000"))),
    agentDayRequests: Math.max(1, Math.floor(nonNegative(policyCaps.agentDayRequests, env.DEFAULT_AGENT_DAY_REQUESTS))),
  };
}

export async function createAgent(
  env: Env,
  input: { tenantId?: string; tenantName?: string; agentName: string; memory?: boolean; policy?: Policy },
): Promise<{ tenantId: string; agentId: string; keyId: string; key: string }> {
  const tenantId = (input.tenantId ?? slugify(input.tenantName ?? "default")).slice(0, 64);
  const tenantName = (input.tenantName ?? tenantId).slice(0, 100);
  const agentId = crypto.randomUUID();
  const keyId = crypto.randomUUID();
  const key = randomToken("tisr_");
  const keyHash = await sha256Hex(key);
  const agentPolicy: Policy = {
    memory: input.memory ?? true,
    ...(input.policy ?? {}),
  };

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tenants (id, name, created_at, policy_json) VALUES (?, ?, ?, '{}') ON CONFLICT(id) DO NOTHING",
    ).bind(tenantId, tenantName, Date.now()),
    env.DB.prepare(
      "INSERT INTO agents (id, tenant_id, name, created_at, policy_json, disabled) VALUES (?, ?, ?, ?, ?, 0)",
    ).bind(agentId, tenantId, input.agentName.slice(0, 100), Date.now(), JSON.stringify(agentPolicy)),
    env.DB.prepare(
      "INSERT INTO api_keys (id, tenant_id, agent_id, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(keyId, tenantId, agentId, keyHash, key.slice(0, 12), Date.now()),
  ]);

  return { tenantId, agentId, keyId, key };
}

export async function revokeKey(env: Env, keyId: string): Promise<boolean> {
  const result = await env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(Date.now(), keyId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export function requireAdmin(env: Env, header: string | undefined): void {
  if (!env.ADMIN_TOKEN) {
    throw new RouterError(503, "admin_disabled", "Admin routes are off. Set the ADMIN_TOKEN secret.");
  }
  if (!header || !constantTimeEqual(header, env.ADMIN_TOKEN)) {
    throw new RouterError(401, "admin_unauthorized", "Bad admin token.");
  }
}

function nonNegative(value: unknown, fallback: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    const fallbackNumber = Number(fallback);
    return Number.isFinite(fallbackNumber) ? fallbackNumber : 0;
  }
  return parsed;
}
