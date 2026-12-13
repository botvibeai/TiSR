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
  // The dashboard page holds no data. It asks for the admin token and then
  // calls /admin/savings, which stays protected.
  if (c.req.method === "GET" && c.req.path.endsWith("/dashboard")) return next();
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
                tokens_cached, cost_usd, baseline_usd, saved_usd, cache_status, status, latency_ms, error_code
         FROM requests WHERE agent_id = ? ORDER BY ts DESC LIMIT ?`,
      ).bind(agentId, limit)
    : c.env.DB.prepare(
        `SELECT request_id, ts, tenant_id, agent_id, lane_id, requested_model, tokens_in, tokens_out,
                tokens_cached, cost_usd, baseline_usd, saved_usd, cache_status, status, latency_ms, error_code
         FROM requests ORDER BY ts DESC LIMIT ?`,
      ).bind(limit);
  const { results } = await statement.all<Record<string, unknown>>();
  return c.json({ data: results ?? [] });
});

/**
 * Savings meter.
 * baseline_usd is what the same tokens would cost on the priciest lane that could
 * serve the request. saved_usd is baseline_usd minus cost_usd, so a cheap pick and
 * a cache hit both show up as savings.
 */
admin.get("/savings", async (c) => {
  const days = clamp(Number(c.req.query("days") ?? 7) || 7, 1, 90);
  const tenantId = c.req.query("tenant_id") || null;
  const agentId = c.req.query("agent_id") || null;
  const from = Date.now() - days * 24 * 60 * 60 * 1000;
  const where = savingsFilter(from, tenantId, agentId);
  const db = c.env.DB;

  const totalsQuery = db.prepare(
    `SELECT COUNT(*) AS requests,
            COALESCE(SUM(cost_usd), 0) AS spend_usd,
            COALESCE(SUM(baseline_usd), 0) AS baseline_usd,
            COALESCE(SUM(saved_usd), 0) AS saved_usd,
            COALESCE(SUM(tokens_in), 0) AS tokens_in,
            COALESCE(SUM(tokens_out), 0) AS tokens_out,
            COALESCE(SUM(tokens_cached), 0) AS tokens_cached,
            COALESCE(SUM(CASE WHEN cache_status <> 'none' THEN 1 ELSE 0 END), 0) AS cache_hits,
            COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS refused
     FROM requests WHERE ${where.sql}`,
  ).bind(...where.params);

  const dailyQuery = db.prepare(
    `SELECT date(ts / 1000, 'unixepoch') AS day, COUNT(*) AS requests,
            COALESCE(SUM(cost_usd), 0) AS spend_usd,
            COALESCE(SUM(baseline_usd), 0) AS baseline_usd,
            COALESCE(SUM(saved_usd), 0) AS saved_usd,
            COALESCE(SUM(tokens_cached), 0) AS tokens_cached
     FROM requests WHERE ${where.sql}
     GROUP BY day ORDER BY day ASC`,
  ).bind(...where.params);

  const groupQuery = (column: string) =>
    db.prepare(
      `SELECT ${column} AS key, COUNT(*) AS requests,
              COALESCE(SUM(cost_usd), 0) AS spend_usd,
              COALESCE(SUM(baseline_usd), 0) AS baseline_usd,
              COALESCE(SUM(saved_usd), 0) AS saved_usd,
              COALESCE(SUM(tokens_cached), 0) AS tokens_cached
       FROM requests WHERE ${where.sql}
       GROUP BY ${column} ORDER BY spend_usd DESC LIMIT 25`,
    ).bind(...where.params);

  const [totals, daily, lanes] = await Promise.all([
    totalsQuery.first<Record<string, unknown>>(),
    dailyQuery.all<Record<string, unknown>>(),
    groupQuery("lane_id").all<Record<string, unknown>>(),
  ]);

  return c.json({
    window: {
      days,
      from: new Date(from).toISOString(),
      to: new Date().toISOString(),
      tenant_id: tenantId,
      agent_id: agentId,
    },
    totals: savingsRow(totals ?? {}),
    daily: (daily.results ?? []).map((row) => ({ day: String(row.day ?? ""), ...savingsGroupRow(row) })),
    lanes: (lanes.results ?? []).map((row) => ({ lane_id: String(row.key ?? "none"), ...savingsGroupRow(row) })),
    note: "baseline_usd is what the same tokens would cost on the priciest lane that could serve the request. saved_usd is baseline_usd minus cost_usd.",
  });
});

admin.get("/dashboard", (c) => c.html(DASHBOARD_HTML));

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

function savingsFilter(from: number, tenantId: string | null, agentId: string | null): { sql: string; params: unknown[] } {
  const clauses = ["ts >= ?"];
  const params: unknown[] = [from];
  if (tenantId) {
    clauses.push("tenant_id = ?");
    params.push(tenantId);
  }
  if (agentId) {
    clauses.push("agent_id = ?");
    params.push(agentId);
  }
  return { sql: clauses.join(" AND "), params };
}

function savingsRow(row: Record<string, unknown>): Record<string, unknown> {
  const requests = whole(row.requests);
  const spendUsd = amount(row.spend_usd);
  const baselineUsd = amount(row.baseline_usd);
  const savedUsd = amount(row.saved_usd);
  const cacheHits = whole(row.cache_hits);
  return {
    requests,
    spend_usd: spendUsd,
    baseline_usd: baselineUsd,
    saved_usd: savedUsd,
    savings_pct: baselineUsd > 0 ? Math.round((savedUsd / baselineUsd) * 1000) / 10 : 0,
    tokens_in: whole(row.tokens_in),
    tokens_out: whole(row.tokens_out),
    tokens_cached: whole(row.tokens_cached),
    cache_hits: cacheHits,
    cache_hit_rate_pct: requests > 0 ? Math.round((cacheHits / requests) * 1000) / 10 : 0,
    refused: whole(row.refused),
  };
}

function savingsGroupRow(row: Record<string, unknown>): Record<string, unknown> {
  const spendUsd = amount(row.spend_usd);
  const baselineUsd = amount(row.baseline_usd);
  const savedUsd = amount(row.saved_usd);
  return {
    requests: whole(row.requests),
    spend_usd: spendUsd,
    baseline_usd: baselineUsd,
    saved_usd: savedUsd,
    savings_pct: baselineUsd > 0 ? Math.round((savedUsd / baselineUsd) * 1000) / 10 : 0,
    tokens_cached: whole(row.tokens_cached),
  };
}

function amount(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 1e6) / 1e6 : 0;
}

function whole(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TiSR savings</title>
<style>
  :root { color-scheme: dark light; }
  body { font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: #0f1115; color: #e8eaed; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .muted { color: #9aa0a6; font-size: 13px; }
  .bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 16px 0; }
  input, select, button { font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid #333a44; background: #171a21; color: inherit; }
  button { background: #2563eb; border-color: #2563eb; cursor: pointer; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .card { background: #171a21; border: 1px solid #262b33; border-radius: 12px; padding: 14px; }
  .card .k { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #9aa0a6; }
  .card .v { font-size: 22px; margin-top: 6px; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 24px; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: 8px 10px; border-bottom: 1px solid #262b33; white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #9aa0a6; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: .05em; color: #9aa0a6; margin: 24px 0 8px; }
  .err { color: #f87171; margin: 12px 0; }
  .pos { color: #4ade80; }
  @media (prefers-color-scheme: light) {
    body { background: #fff; color: #111; }
    .card, input, select { background: #f6f7f9; border-color: #d7dbe0; }
    th, td { border-color: #e6e8eb; }
  }
</style>
</head>
<body>
<h1>TiSR savings</h1>
<p class="muted">What the calls cost, and what they would cost on the priciest lane that could serve them.</p>
<div class="bar">
  <input id="token" type="password" placeholder="Admin token" autocomplete="off">
  <select id="days">
    <option value="1">1 day</option>
    <option value="7" selected>7 days</option>
    <option value="30">30 days</option>
    <option value="90">90 days</option>
  </select>
  <button id="go">Load</button>
  <span id="status" class="muted"></span>
</div>
<p id="error" class="err" hidden></p>
<div class="cards" id="cards"></div>
<h2>By day</h2>
<div id="daily"></div>
<h2>By lane</h2>
<div id="lanes"></div>
<script>
var tokenInput = document.getElementById('token');
var daysInput = document.getElementById('days');
var statusEl = document.getElementById('status');
var errorEl = document.getElementById('error');

function esc(value) {
  return String(value).replace(/[&<>"]/g, function (ch) {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    return '&quot;';
  });
}
function money(value) { return '$' + Number(value || 0).toFixed(4); }
function int(value) { return Number(value || 0).toLocaleString(); }
function pct(value) { return Number(value || 0).toFixed(1) + '%'; }

function table(head, rows) {
  if (!rows.length) return '<p class="muted">No data in this window.</p>';
  var html = '<table><thead><tr>';
  head.forEach(function (h) { html += '<th>' + esc(h) + '</th>'; });
  html += '</tr></thead><tbody>';
  rows.forEach(function (row) {
    html += '<tr>';
    row.forEach(function (cell, index) {
      html += '<td>' + (index === 0 ? esc(cell) : cell) + '</td>';
    });
    html += '</tr>';
  });
  return html + '</tbody></table>';
}

function render(data) {
  var t = data.totals;
  var cards = [
    ['Spend', money(t.spend_usd)],
    ['Baseline', money(t.baseline_usd)],
    ['Saved', '<span class="pos">' + money(t.saved_usd) + '</span>'],
    ['Savings', pct(t.savings_pct)],
    ['Requests', int(t.requests)],
    ['Refused', int(t.refused)],
    ['Cached tokens', int(t.tokens_cached)],
    ['Cache hit rate', pct(t.cache_hit_rate_pct)]
  ];
  document.getElementById('cards').innerHTML = cards.map(function (card) {
    return '<div class="card"><div class="k">' + esc(card[0]) + '</div><div class="v">' + card[1] + '</div></div>';
  }).join('');

  document.getElementById('daily').innerHTML = table(
    ['Day', 'Requests', 'Spend', 'Baseline', 'Saved', 'Cached tokens'],
    data.daily.map(function (row) {
      return [row.day, int(row.requests), money(row.spend_usd), money(row.baseline_usd), money(row.saved_usd), int(row.tokens_cached)];
    })
  );
  document.getElementById('lanes').innerHTML = table(
    ['Lane', 'Requests', 'Spend', 'Baseline', 'Saved', 'Cached tokens'],
    data.lanes.map(function (row) {
      return [row.lane_id, int(row.requests), money(row.spend_usd), money(row.baseline_usd), money(row.saved_usd), int(row.tokens_cached)];
    })
  );
}

async function load() {
  errorEl.hidden = true;
  statusEl.textContent = 'Loading...';
  sessionStorage.setItem('tisr_admin', tokenInput.value);
  try {
    var res = await fetch('/admin/savings?days=' + encodeURIComponent(daysInput.value), {
      headers: { 'x-admin-token': tokenInput.value }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + '. Check the admin token.');
    render(await res.json());
    statusEl.textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch (err) {
    errorEl.hidden = false;
    errorEl.textContent = err.message;
    statusEl.textContent = '';
  }
}

tokenInput.value = sessionStorage.getItem('tisr_admin') || '';
document.getElementById('go').addEventListener('click', load);
daysInput.addEventListener('change', load);
if (tokenInput.value) load();
</script>
</body>
</html>`;
