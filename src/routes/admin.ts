import { Hono } from "hono";
import type { Context } from "hono";
import type { Env, Lane, Policy, Transport } from "../types";
import { createAgent, requireAdmin, revokeKey } from "../core/auth";
import { invalidateCatalog, parseCapabilities } from "../core/catalog";
import { ledgerCall } from "../core/budget";
import { RouterError } from "../core/errors";
import { clamp, slugify } from "../core/util";

export const admin = new Hono<{ Bindings: Env }>();

admin.use("*", async (c, next) => {
  requireAdmin(c.env, c.req.header("x-admin-token"));
  await next();
});

admin.post("/agents", async (c) => {
  const body = await readJson(c);
  const agentName = String(body.agent ?? body.agent_name ?? "").trim();
  if (!agentName) throw new RouterError(400, "missing_agent", "Send an agent name.");
  const tenantId = body.tenant_id ? slugify(String(body.tenant_id)) : undefined;
  const result = await createAgent(c.env, {
    tenantId,
    tenantName: body.tenant ? String(body.tenant) : undefined,
    agentName,
    memory: body.memory !== false,
    policy: typeof body.policy === "object" && body.policy ? body.policy as Policy : undefined,
  });
  return c.json({ ok: true, ...result });
});

admin.get("/lanes", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM lanes ORDER BY provider, quality, id").all<Record<string, unknown>>();
  const data = (results ?? []).map((row) => ({
    ...row,
    capabilities: parseCapabilities(row.capabilities as string),
  }));
  return c.json({ data });
});

admin.post("/lanes", async (c) => {
  const body = await readJson(c);
  const lane = laneFromBody(body, null);
  await upsertLane(c.env, lane);
  await invalidateCatalog(c.env);
  return c.json({ ok: true, lane }, 201);
});

admin.patch("/lanes/:id", async (c) => {
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT * FROM lanes WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!existing) throw new RouterError(404, "lane_not_found", `No lane ${id}.`);
  const body = await readJson(c);
  const lane = laneFromBody(body, {
    ...(existing as unknown as Lane),
    capabilities: parseCapabilities(existing.capabilities as string),
  });
  lane.id = id;
  await upsertLane(c.env, lane);
  await invalidateCatalog(c.env);
  return c.json({ ok: true, lane });
});

admin.get("/usage", async (c) => {
  const limit = clamp(Number(c.req.query("limit") ?? 100) || 100, 1, 500);
  const agentId = c.req.query("agent_id");
  const statement = agentId
    ? c.env.DB.prepare(
        `SELECT request_id, ts, tenant_id, agent_id, lane_id, requested_model, tokens_in, tokens_out,
                cost_usd, saved_usd, cache_status, status, latency_ms, error_code
         FROM requests WHERE agent_id = ? ORDER BY ts DESC LIMIT ?`,
      ).bind(agentId, limit)
    : c.env.DB.prepare(
        `SELECT request_id, ts, tenant_id, agent_id, lane_id, requested_model, tokens_in, tokens_out,
                cost_usd, saved_usd, cache_status, status, latency_ms, error_code
         FROM requests ORDER BY ts DESC LIMIT ?`,
      ).bind(limit);
  const { results } = await statement.all<Record<string, unknown>>();
  return c.json({ data: results ?? [] });
});

admin.get("/budget/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const [tenant, global] = await Promise.all([
    ledgerCall(c.env, tenantId, "/state", {}),
    ledgerCall(c.env, "__global__", "/state", {}),
  ]);
  return c.json({ tenant, global });
});

admin.post("/kill", async (c) => {
  const body = await readJson(c);
  const scope = String(body.scope ?? "");
  const on = body.on === true;
  if (scope === "global") {
    await ledgerCall(c.env, "__global__", "/kill", { scope: "global", on });
    return c.json({ ok: true, scope, on });
  }
  const tenantId = String(body.tenant_id ?? "");
  if (!tenantId) throw new RouterError(400, "missing_tenant", "Send tenant_id for a tenant or agent kill.");
  if (scope === "tenant") {
    await ledgerCall(c.env, tenantId, "/kill", { scope: "tenant", on });
    return c.json({ ok: true, scope, tenant_id: tenantId, on });
  }
  if (scope === "agent") {
    const agentId = String(body.agent_id ?? "");
    if (!agentId) throw new RouterError(400, "missing_agent", "Send agent_id for an agent kill.");
    await ledgerCall(c.env, tenantId, "/kill", { scope: "agent", agentId, on });
    return c.json({ ok: true, scope, tenant_id: tenantId, agent_id: agentId, on });
  }
  throw new RouterError(400, "bad_scope", "scope must be global, tenant or agent.");
});

admin.post("/keys/revoke", async (c) => {
  const body = await readJson(c);
  const keyId = String(body.key_id ?? "");
  if (!keyId) throw new RouterError(400, "missing_key", "Send key_id.");
  const revoked = await revokeKey(c.env, keyId);
  if (!revoked) throw new RouterError(404, "key_not_found", "No active key with that id.");
  return c.json({ ok: true, key_id: keyId });
});

async function readJson(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch {
    throw new RouterError(400, "invalid_json", "The request body must be a JSON object.");
  }
}

function laneFromBody(body: Record<string, unknown>, existing: Lane | null): Lane {
  const provider = String(body.provider ?? existing?.provider ?? "").trim();
  const model = String(body.model ?? existing?.model ?? "").trim();
  if (!provider || !model) throw new RouterError(400, "missing_model", "Send provider and model.");
  const transport = String(body.transport ?? existing?.transport ?? "direct") as Transport;
  if (transport !== "direct" && transport !== "gateway") {
    throw new RouterError(400, "bad_transport", "transport must be direct or gateway.");
  }

  const freeValue = body.free !== undefined ? body.free : existing?.free === 1;
  const free = freeValue === true || freeValue === 1 ? 1 : 0;
  const input = num(body.input_usd_per_mtok, existing?.input_usd_per_mtok ?? 0);
  const output = num(body.output_usd_per_mtok, existing?.output_usd_per_mtok ?? 0);
  const cached = body.cached_input_usd_per_mtok === null
    ? null
    : num(body.cached_input_usd_per_mtok, existing?.cached_input_usd_per_mtok ?? 0);
  if (free === 0 && input === 0 && output === 0) {
    throw new RouterError(400, "unpriced_lane", "Set a price, or mark the lane free with free: true.");
  }

  const context = Math.max(1, Math.floor(num(body.context_tokens, existing?.context_tokens ?? 131072)));
  const maxOutput = Math.max(1, Math.floor(num(body.max_output_tokens, existing?.max_output_tokens ?? 8192)));
  const capabilities = body.capabilities !== undefined
    ? parseCapabilities(body.capabilities as string | string[])
    : existing?.capabilities ?? [];

  return {
    id: String(body.id ?? existing?.id ?? `${provider}:${model}`),
    provider,
    model,
    transport,
    base_url: body.base_url !== undefined
      ? (body.base_url === null ? null : String(body.base_url))
      : existing?.base_url ?? null,
    input_usd_per_mtok: input,
    output_usd_per_mtok: output,
    cached_input_usd_per_mtok: cached,
    context_tokens: context,
    max_output_tokens: maxOutput,
    capabilities,
    quality: clamp(Math.floor(num(body.quality, existing?.quality ?? 2)), 1, 4),
    tier: String(body.tier ?? existing?.tier ?? "cheap"),
    free,
    rpm_limit: resolveRpmLimit(body.rpm_limit, existing?.rpm_limit ?? null),
    enabled: boolInt(body.enabled, existing?.enabled ?? 0),
    zdr: boolInt(body.zdr, existing?.zdr ?? 0),
    price_note: body.price_note === null
      ? null
      : String(body.price_note ?? existing?.price_note ?? "").slice(0, 300) || null,
    updated_at: Date.now(),
  };
}

async function upsertLane(env: Env, lane: Lane): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO lanes (
      id, provider, model, transport, base_url, input_usd_per_mtok, output_usd_per_mtok,
      cached_input_usd_per_mtok, context_tokens, max_output_tokens, capabilities, quality,
      tier, free, rpm_limit, enabled, zdr, price_note, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider = excluded.provider,
      model = excluded.model,
      transport = excluded.transport,
      base_url = excluded.base_url,
      input_usd_per_mtok = excluded.input_usd_per_mtok,
      output_usd_per_mtok = excluded.output_usd_per_mtok,
      cached_input_usd_per_mtok = excluded.cached_input_usd_per_mtok,
      context_tokens = excluded.context_tokens,
      max_output_tokens = excluded.max_output_tokens,
      capabilities = excluded.capabilities,
      quality = excluded.quality,
      tier = excluded.tier,
      free = excluded.free,
      rpm_limit = excluded.rpm_limit,
      enabled = excluded.enabled,
      zdr = excluded.zdr,
      price_note = excluded.price_note,
      updated_at = excluded.updated_at`,
  ).bind(
    lane.id,
    lane.provider,
    lane.model,
    lane.transport,
    lane.base_url,
    lane.input_usd_per_mtok,
    lane.output_usd_per_mtok,
    lane.cached_input_usd_per_mtok,
    lane.context_tokens,
    lane.max_output_tokens,
    JSON.stringify(lane.capabilities),
    lane.quality,
    lane.tier,
    lane.free,
    lane.rpm_limit,
    lane.enabled,
    lane.zdr,
    lane.price_note,
    lane.updated_at,
  ).run();
}

function num(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RouterError(400, "bad_number", `Expected a non-negative number, got ${String(value)}.`);
  }
  return parsed;
}

function boolInt(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 1 || value === "1" ? 1 : 0;
}

function resolveRpmLimit(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (value === undefined) return fallback;
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
