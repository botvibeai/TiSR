import type { Context } from "hono";
import { z } from "zod";
import type { AuthContext, Env, Lane } from "../types";
import { authenticate, resolveCaps } from "../core/auth";
import { loadLanes, laneUsable } from "../core/catalog";
import { chooseLane, lastUserText } from "../core/router";
import { actualCostUsd, estimateInputTokens, expectedTokens, expectedUsd, readUsage } from "../core/cost";
import { classifyError, dispatch, retryAfterMs } from "../core/dispatch";
import { exactCacheKey, readExactCache, writeExactCache } from "../core/cache";
import { release, reserve, sessionCall, settle, topUp, type ReserveFailure } from "../core/budget";
import { injectMemory, recallMemory, rememberTurn, wantsMemory } from "../core/memory";
import { prefixInfo, readPrefixLane, writePrefixLane } from "../core/prefix";
import { RouterError } from "../core/errors";
import { redactSecrets, sha256Hex } from "../core/util";

const MessageSchema = z.object({
  role: z.string().min(1),
  content: z.unknown().optional(),
  name: z.string().optional(),
  tool_calls: z.unknown().optional(),
  tool_call_id: z.string().optional(),
}).passthrough();

const ChatSchema = z.object({
  model: z.string().min(1).max(200).optional(),
  messages: z.array(MessageSchema).min(1),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().max(200_000).optional(),
  max_completion_tokens: z.number().int().positive().max(200_000).optional(),
  stream: z.boolean().optional(),
  tools: z.array(z.unknown()).optional(),
  response_format: z.unknown().optional(),
  stream_options: z.unknown().optional(),
  n: z.number().int().min(1).max(4).optional(),
}).passthrough();

interface SessionSnapshot {
  lastLaneId?: string;
  prefixTokens: number;
  turns: number;
}

interface RequestLog {
  requestId: string;
  tenantId: string;
  agentId: string;
  sessionId: string;
  laneId: string;
  requestedModel: string;
  inputTokens: number;
  outputTokens: number;
  tokensCached: number;
  costUsd: number;
  baselineUsd: number;
  savedUsd: number;
  cacheStatus: string;
  status: number;
  latencyMs: number;
  reason: string;
  errorCode: string | null;
}

interface StreamOptions {
  env: Env;
  lane: Lane;
  baselineLane: Lane;
  prefixHash: string;
  sessionId: string;
  userId: string;
  tenantId: string;
  agentId: string;
  inputTokens: number;
  requestId: string;
  tenantReservationId: string;
  globalReservationId: string;
  messages: Array<Record<string, unknown>>;
  virtualModel: string;
  memoryOn: boolean;
  startedAt: number;
  reason: string;
}

export async function handleChat(c: Context<{ Bindings: Env }>): Promise<Response> {
  const startedAt = Date.now();
  const requestId = crypto.randomUUID();
  const auth = await authenticate(c.env, c.req.header("authorization"));
  if (!auth) {
    throw new RouterError(401, "invalid_api_key", "Missing or invalid API key. Send Authorization: Bearer tisr_...");
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new RouterError(400, "invalid_json", "The request body must be JSON.");
  }

  const parsed = ChatSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RouterError(400, "invalid_request", "Invalid chat request.", parsed.error.issues.slice(0, 5));
  }

  const body = parsed.data;
  const prefix = await prefixInfo(body.messages, body.tools);
  const virtualModel = body.model ?? "tisr/auto";
  let messages = body.messages as Array<Record<string, unknown>>;
  const stream = body.stream === true;
  const maxOutput = Math.max(1, Math.min(body.max_completion_tokens ?? body.max_tokens ?? 1024, 8192));

  const sessionId = (c.req.header("x-tisr-session") || await deriveSessionId(auth.agentId, messages)).slice(0, 200);
  const taskId = (c.req.header("x-tisr-task") || sessionId).slice(0, 200);
  const userId = (c.req.header("x-tisr-user") || auth.tenantId).slice(0, 200);

  const loopKey = await sha256Hex(JSON.stringify({
    last: messages[messages.length - 1] ?? null,
    tools: body.tools ?? null,
  }));
  const loop = (await sessionCall(c.env, sessionId, "/loop", { hash: loopKey })) as { loop: boolean };
  if (loop.loop) {
    throw new RouterError(429, "loop_detected", "This agent repeated the same request too many times. Stop the agent and check its loop.");
  }
  const session = (await sessionCall(c.env, sessionId, "/get", {})) as SessionSnapshot;
  const prefixLane = await readPrefixLane(c.env, prefix.hash);

  const memoryPolicy = auth.agentPolicy.memory !== undefined ? auth.agentPolicy : auth.tenantPolicy;
  const memoryOn = wantsMemory(c.req.header("x-tisr-memory"), memoryPolicy);
  let memoryUsed = false;
  if (memoryOn) {
    const query = lastUserText(messages).slice(0, 1000);
    const memory = query
      ? await recallMemory(c.env, { query, userId, agentId: auth.agentId, sessionId })
      : null;
    if (memory) {
      messages = injectMemory(messages, memory);
      memoryUsed = true;
    }
  }

  const inputTokens = estimateInputTokens(messages, body.tools);
  const lanes = (await loadLanes(c.env)).filter((lane) => laneUsable(c.env, lane));
  if (!lanes.length) {
    throw new RouterError(503, "no_lanes", "No provider key is set. Add a provider key to Cloudflare and redeploy.");
  }

  const decision = chooseLane(lanes, {
    virtualModel,
    messages,
    tools: body.tools,
    responseFormat: body.response_format,
    maxOutputTokens: maxOutput,
    lastLaneId: session.lastLaneId || prefixLane || undefined,
    prefixTokens: session.prefixTokens || inputTokens,
    dataClass: c.req.header("x-tisr-data-class"),
  });

  const cacheable = !stream
    && !memoryUsed
    && !(body.tools && body.tools.length > 0)
    && (body.temperature ?? 1) <= 0.1
    && (body.n ?? 1) === 1;
  const cacheKey = cacheable
    ? await exactCacheKey({
        model: virtualModel,
        messages,
        temperature: body.temperature ?? null,
        top_p: body.top_p ?? null,
        max_tokens: maxOutput,
        response_format: body.response_format ?? null,
        seed: (body as Record<string, unknown>).seed ?? null,
      })
    : null;

  if (cacheKey) {
    const hit = await readExactCache(c.env, cacheKey);
    if (hit) {
      const hitOutputTokens = Math.max(0, Math.floor(hit.outputTokens ?? 0));
      const baselineUsd = actualCostUsd(decision.baselineLane, {
        inputTokens,
        outputTokens: hitOutputTokens,
        cachedInputTokens: 0,
        reasoningTokens: 0,
      });
      c.executionCtx.waitUntil(logRequest(c.env, {
        requestId,
        tenantId: auth.tenantId,
        agentId: auth.agentId,
        sessionId,
        laneId: hit.laneId,
        requestedModel: virtualModel,
        inputTokens,
        outputTokens: hitOutputTokens,
        tokensCached: 0,
        costUsd: 0,
        baselineUsd,
        savedUsd: baselineUsd,
        cacheStatus: "exact",
        status: 200,
        latencyMs: Date.now() - startedAt,
        reason: decision.reason,
        errorCode: null,
      }));
      c.executionCtx.waitUntil(sessionCall(c.env, sessionId, "/record", {
        laneId: hit.laneId,
        prefixTokens: inputTokens,
      }));
      c.executionCtx.waitUntil(writePrefixLane(c.env, prefix.hash, hit.laneId));
      return c.json(hit.response, 200, {
        ...responseHeaders(c.env, hit.laneId, requestId, 0, prefix.tokens),
        "x-tisr-cache": "exact",
        "x-tisr-cost-usd": "0.000000",
        "x-tisr-cached-tokens": "0",
      });
    }
  }

  const held = await holdBudget(c.env, auth, taskId, decision.lane, decision.candidates, inputTokens, maxOutput);
  if (!held.ok) {
    const error = budgetError(held.failure);
    c.executionCtx.waitUntil(logRequest(c.env, {
      requestId,
      tenantId: auth.tenantId,
      agentId: auth.agentId,
      sessionId,
      laneId: held.failure.laneId ?? "none",
      requestedModel: virtualModel,
      inputTokens,
      outputTokens: 0,
      tokensCached: 0,
      costUsd: 0,
      baselineUsd: 0,
      savedUsd: 0,
      cacheStatus: "none",
      status: error.status,
      latencyMs: Date.now() - startedAt,
      reason: decision.reason,
      errorCode: error.code,
    }));
    throw error;
  }

  const hold = held.hold;
  const amount = hold.amountUsd;
  const downgraded = hold.lane.id !== decision.lane.id;

  const releaseBoth = async (): Promise<void> => {
    await Promise.allSettled([
      release(c.env, auth.tenantId, hold.tenantReservationId),
      release(c.env, "__global__", hold.globalReservationId),
    ]);
  };
  const settleBoth = async (usd: number, tokens: number): Promise<void> => {
    await Promise.allSettled([
      settle(c.env, auth.tenantId, hold.tenantReservationId, usd, tokens),
      settle(c.env, "__global__", hold.globalReservationId, usd, tokens),
    ]);
  };

  const upstreamBody: Record<string, unknown> = { ...body, messages, stream };
  if (upstreamBody.max_completion_tokens) upstreamBody.max_completion_tokens = maxOutput;
  if (upstreamBody.max_tokens) upstreamBody.max_tokens = maxOutput;
  if (!upstreamBody.max_tokens && !upstreamBody.max_completion_tokens) upstreamBody.max_tokens = maxOutput;

  let upstream: Response | null = null;
  let lane = hold.lane;
  let lastError = "";
  let reservedUsd = hold.amountUsd;
  let reservedTokens = hold.tokens;
  const attempts = [hold.lane, ...decision.candidates.filter((candidate) => candidate.id !== hold.lane.id)];

  for (const candidate of attempts) {
    if (candidate.id !== hold.lane.id) {
      const cooling = (await sessionCall(c.env, sessionId, "/cooling", { laneId: candidate.id })) as { cooling: boolean };
      if (cooling.cooling) continue;

      // A fallback can cost more than the lane we held. Raise the hold first,
      // or skip the lane. The minute bucket must stay honest.
      const extraUsd = Math.max(0, expectedUsd(candidate, inputTokens, maxOutput) - reservedUsd);
      const extraTokens = Math.max(0, expectedTokens(candidate, inputTokens, maxOutput) - reservedTokens);
      if (extraUsd > 0 || extraTokens > 0) {
        const raised = await topUp(c.env, auth.tenantId, hold.tenantReservationId, extraUsd, extraTokens, resolveCaps(c.env, auth));
        if (!raised.ok) continue;
        const globalRaised = await topUp(c.env, "__global__", hold.globalReservationId, extraUsd, extraTokens, resolveCaps(c.env, auth));
        if (!globalRaised.ok) continue;
        reservedUsd += extraUsd;
        reservedTokens += extraTokens;
      }
    }

    try {
      const response = await dispatch(c.env, candidate, upstreamBody, requestId, auth);
      if (response.ok) {
        upstream = response;
        lane = candidate;
        break;
      }

      const text = redactSecrets(await response.text());
      const cls = classifyError(response.status, text);
      lastError = `${response.status} ${cls.code}: ${text}`;
      const cooldown = retryAfterMs(response.headers) ?? cls.cooldownMs;
      if (cooldown > 0) {
        c.executionCtx.waitUntil(sessionCall(c.env, sessionId, "/cooldown", {
          laneId: candidate.id,
          ms: cooldown,
        }));
      }

      if (!cls.retryable) {
        await releaseBoth();
        const status = response.status === 400 || response.status === 404 || response.status === 422
          ? 400
          : 502;
        throw new RouterError(status, cls.code, lastError);
      }
    } catch (error) {
      if (error instanceof RouterError) {
        await releaseBoth();
        throw error;
      }
      lastError = redactSecrets(error instanceof Error ? error.message : String(error));
      c.executionCtx.waitUntil(sessionCall(c.env, sessionId, "/cooldown", {
        laneId: candidate.id,
        ms: 30_000,
      }));
    }
  }

  if (!upstream) {
    await releaseBoth();
    throw new RouterError(502, "all_lanes_failed", lastError || "All lanes failed.");
  }

  if (stream) {
    if (!upstream.body) {
      await releaseBoth();
      throw new RouterError(502, "empty_stream", "The provider returned no stream body.");
    }
    const [client, monitor] = upstream.body.tee();
    c.executionCtx.waitUntil(finalizeStream(monitor, {
      env: c.env,
      lane,
      baselineLane: decision.baselineLane,
      prefixHash: prefix.hash,
      sessionId,
      userId,
      tenantId: auth.tenantId,
      agentId: auth.agentId,
      inputTokens,
      requestId,
      tenantReservationId: hold.tenantReservationId,
      globalReservationId: hold.globalReservationId,
      messages,
      virtualModel,
      memoryOn,
      startedAt,
      reason: decision.reason,
    }));
    return new Response(client, {
      status: 200,
      headers: {
        ...responseHeaders(c.env, lane.id, requestId, amount, prefix.tokens),
        ...downgradeHeaders(downgraded, hold.lane.id),
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      },
    });
  }

  const rawText = await upstream.text();
  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    await releaseBoth();
    throw new RouterError(502, "provider_bad_json", redactSecrets(rawText.slice(0, 500)));
  }

  const typed = payload as { error?: unknown; choices?: unknown };
  if (typed.error || !Array.isArray(typed.choices)) {
    await releaseBoth();
    c.executionCtx.waitUntil(sessionCall(c.env, sessionId, "/cooldown", {
      laneId: lane.id,
      ms: 60_000,
    }));
    throw new RouterError(502, "provider_error_in_200", redactSecrets(JSON.stringify(payload).slice(0, 1000)));
  }

  const usage = readUsage(payload, inputTokens);
  const charged = actualCostUsd(lane, usage);
  const baselineUsd = actualCostUsd(decision.baselineLane, usage);
  await settleBoth(charged, usage.inputTokens + usage.outputTokens + usage.reasoningTokens);
  c.executionCtx.waitUntil(writePrefixLane(c.env, prefix.hash, lane.id));

  const assistantText = extractAssistantText(payload);
  const toolCalls = (payload as { choices?: Array<{ message?: { tool_calls?: unknown } }> })
    .choices?.[0]?.message?.tool_calls;

  c.executionCtx.waitUntil(logRequest(c.env, {
    requestId,
    tenantId: auth.tenantId,
    agentId: auth.agentId,
    sessionId,
    laneId: lane.id,
    requestedModel: virtualModel,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    tokensCached: usage.cachedInputTokens,
    costUsd: charged,
    baselineUsd,
    savedUsd: Math.max(0, baselineUsd - charged),
    cacheStatus: "none",
    status: 200,
    latencyMs: Date.now() - startedAt,
    reason: decision.reason,
    errorCode: null,
  }));
  c.executionCtx.waitUntil(sessionCall(c.env, sessionId, "/record", {
    laneId: lane.id,
    prefixTokens: usage.inputTokens,
  }));

  if (cacheKey && assistantText && !toolCalls) {
    c.executionCtx.waitUntil(writeExactCache(c.env, cacheKey, {
      response: payload,
      laneId: lane.id,
      costUsd: charged,
      outputTokens: usage.outputTokens,
      createdAt: Date.now(),
    }));
  }
  if (memoryOn) {
    c.executionCtx.waitUntil(rememberTurn(c.env, {
      userText: lastUserText(messages),
      assistantText,
      userId,
      agentId: auth.agentId,
      sessionId,
      tenantId: auth.tenantId,
    }));
  }

  return c.json(payload, 200, {
    ...responseHeaders(c.env, lane.id, requestId, amount, prefix.tokens),
    ...downgradeHeaders(downgraded, hold.lane.id),
    "x-tisr-cost-usd": charged.toFixed(6),
    "x-tisr-cached-tokens": String(usage.cachedInputTokens),
  });
}

async function finalizeStream(stream: ReadableStream<Uint8Array>, opts: StreamOptions): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let toolChars = 0;
  let usage: Record<string, unknown> | null = null;
  let sawDone = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            sawDone = true;
            continue;
          }
          if (!data) continue;
          try {
            const chunk = JSON.parse(data) as {
              usage?: Record<string, unknown>;
              choices?: Array<{ delta?: { content?: unknown; tool_calls?: unknown } }>;
            };
            if (chunk.usage) usage = chunk.usage;
            const delta = chunk.choices?.[0]?.delta;
            if (typeof delta?.content === "string") content += delta.content;
            if (delta?.tool_calls) toolChars += JSON.stringify(delta.tool_calls).length;
          } catch {
            // Partial JSON in a chunk is normal. The next block will carry the rest.
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
  } catch {
    // The client or the provider can close the stream. Settle what we saw.
  } finally {
    const parsed = usage
      ? readUsage({ usage }, opts.inputTokens)
      : {
          inputTokens: opts.inputTokens,
          outputTokens: Math.ceil((content.length + toolChars) / 4),
          cachedInputTokens: 0,
          reasoningTokens: 0,
        };

    const charged = actualCostUsd(opts.lane, parsed);
    const baselineUsd = actualCostUsd(opts.baselineLane, parsed);
    const billedTokens = parsed.inputTokens + parsed.outputTokens + parsed.reasoningTokens;
    await Promise.allSettled([
      settle(opts.env, opts.tenantId, opts.tenantReservationId, charged, billedTokens),
      settle(opts.env, "__global__", opts.globalReservationId, charged, billedTokens),
      // The global reservation lives in the __global__ ledger, not the tenant ledger.
    ]);

    await logRequest(opts.env, {
      requestId: opts.requestId,
      tenantId: opts.tenantId,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      laneId: opts.lane.id,
      requestedModel: opts.virtualModel,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      tokensCached: parsed.cachedInputTokens,
      costUsd: charged,
      baselineUsd,
      savedUsd: Math.max(0, baselineUsd - charged),
      cacheStatus: "none",
      status: 200,
      latencyMs: Date.now() - opts.startedAt,
      reason: opts.reason,
      errorCode: sawDone ? null : "stream_incomplete",
    });

    await sessionCall(opts.env, opts.sessionId, "/record", {
      laneId: opts.lane.id,
      prefixTokens: parsed.inputTokens,
    }).catch(() => undefined);
    await writePrefixLane(opts.env, opts.prefixHash, opts.lane.id).catch(() => undefined);

    if (opts.memoryOn && content) {
      await rememberTurn(opts.env, {
        userText: lastUserText(opts.messages),
        assistantText: content,
        userId: opts.userId,
        agentId: opts.agentId,
        sessionId: opts.sessionId,
        tenantId: opts.tenantId,
      }).catch(() => undefined);
    }
  }
}

async function logRequest(env: Env, log: RequestLog): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO requests (
        request_id, ts, tenant_id, agent_id, session_id, lane_id, requested_model,
        tokens_in, tokens_out, tokens_cached, cost_usd, baseline_usd, saved_usd,
        cache_status, status, latency_ms, reason_json, error_code
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      log.requestId,
      Date.now(),
      log.tenantId,
      log.agentId,
      log.sessionId,
      log.laneId,
      log.requestedModel,
      log.inputTokens,
      log.outputTokens,
      log.tokensCached,
      log.costUsd,
      log.baselineUsd,
      log.savedUsd,
      log.cacheStatus,
      log.status,
      log.latencyMs,
      log.reason,
      log.errorCode,
    ).run();
  } catch (error) {
    console.error("request log failed", error);
  }
}

function responseHeaders(
  env: Env,
  laneId: string,
  requestId: string,
  reservedUsd: number,
  prefixTokens: number,
): Record<string, string> {
  return {
    "x-tisr-lane": laneId,
    "x-tisr-request-id": requestId,
    "x-tisr-reserved-usd": reservedUsd.toFixed(6),
    "x-tisr-prefix-tokens": String(prefixTokens),
    "x-tisr-version": env.ROUTER_VERSION,
  };
}

function extractAssistantText(payload: unknown): string {
  const message = (payload as {
    choices?: Array<{ message?: { content?: unknown } }>;
  }).choices?.[0]?.message;
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => {
        const value = part as { text?: unknown };
        return typeof value.text === "string" ? value.text : "";
      })
      .join("");
  }
  return "";
}

interface Hold {
  lane: Lane;
  tenantReservationId: string;
  globalReservationId: string;
  amountUsd: number;
  tokens: number;
}

/**
 * Hold the expected cost of the chosen lane. If the minute bucket is full, try the
 * next cheaper lane before refusing. Only a day, task or request cap is a hard stop.
 */
async function holdBudget(
  env: Env,
  auth: AuthContext,
  taskId: string,
  chosen: Lane,
  candidates: Lane[],
  inputTokens: number,
  maxOutput: number,
): Promise<{ ok: true; hold: Hold } | { ok: false; failure: ReserveFailure }> {
  const caps = resolveCaps(env, auth);
  const cheaper = candidates
    .filter((lane) => lane.id !== chosen.id)
    .sort((a, b) => expectedUsd(a, inputTokens, maxOutput) - expectedUsd(b, inputTokens, maxOutput));
  let failure: ReserveFailure | null = null;

  for (const lane of [chosen, ...cheaper]) {
    const amountUsd = expectedUsd(lane, inputTokens, maxOutput);
    const tokens = expectedTokens(lane, inputTokens, maxOutput);
    const base = { tenantId: auth.tenantId, agentId: auth.agentId, taskId, amount: amountUsd, tokens, caps };

    const tenantRes = await reserve(env, auth.tenantId, { ...base, scope: "tenant" });
    if (!tenantRes.ok) {
      failure = { ...tenantRes, laneId: lane.id };
      continue;
    }

    const globalRes = await reserve(env, "__global__", { ...base, scope: "global" });
    if (!globalRes.ok) {
      await release(env, auth.tenantId, tenantRes.reservationId);
      failure = { ...globalRes, laneId: lane.id };
      continue;
    }

    return {
      ok: true,
      hold: {
        lane,
        tenantReservationId: tenantRes.reservationId,
        globalReservationId: globalRes.reservationId,
        amountUsd,
        tokens,
      },
    };
  }

  return {
    ok: false,
    failure: failure ?? {
      ok: false,
      kind: "deny",
      code: "budget_unavailable",
      message: "No lane could hold a budget reservation.",
    },
  };
}

/** A throttle is a 429 with retry-after. Only a real budget cap is a 402. */
function budgetError(failure: ReserveFailure): RouterError {
  if (failure.kind === "throttle") {
    const retryMs = Math.max(250, Math.floor(failure.retryAfterMs ?? 1000));
    return new RouterError(
      429,
      "rate_limited",
      failure.message,
      {
        reason: failure.code,
        retry_after_ms: retryMs,
        available_usd: failure.availableUsd ?? null,
        available_tokens: failure.availableTokens ?? null,
      },
      { "retry-after": String(Math.max(1, Math.ceil(retryMs / 1000))) },
    );
  }
  return new RouterError(402, failure.code, failure.message, { reason: failure.code });
}

function downgradeHeaders(downgraded: boolean, laneId: string): Record<string, string> {
  return downgraded ? { "x-tisr-downgrade": laneId } : {};
}

async function deriveSessionId(agentId: string, messages: Array<Record<string, unknown>>): Promise<string> {
  const first = messages.find((message) => message.role === "user") ?? messages[0] ?? {};
  return sha256Hex(`${agentId}:${JSON.stringify(first)}`);
}
