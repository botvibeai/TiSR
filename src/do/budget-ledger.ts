import type { Caps, Env } from "../types";
import {
  adjustBucket,
  bucketWaitMs,
  fullBucket,
  refillBucket,
  takeBucket,
  type Bucket,
  type BucketLimits,
} from "../core/bucket";
import { isoDay, numberOr, roundUsd } from "../core/util";

interface Ledger {
  dayKey: string;
  dayUsd: number;
  dayRequests: number;
  monthKey: string;
  monthUsd: number;
  /** One-minute token bucket for dollars and tokens. Missing on ledgers written before v0.2. */
  bucket?: Bucket;
  tasks: Record<string, number>;
}

interface Reservation {
  id: string;
  amount: number;
  tokens: number;
  agentId: string;
  taskId: string;
  scope: "tenant" | "global";
  expiresAt: number;
}

interface ChargeBody {
  tenantId: string;
  agentId: string;
  taskId: string;
  amount: number;
  tokens: number;
  caps: Caps;
  scope: "tenant" | "global";
  /** A top-up is not a new request, so it must not use up the daily request cap. */
  countRequest?: boolean;
}

export type ChargeFailure = {
  ok: false;
  code: string;
  kind: "throttle" | "deny";
  message: string;
  retryAfterMs?: number;
  availableUsd?: number;
  availableTokens?: number;
};

type ChargeResult =
  | {
      ok: true;
      agentDayUsd: number;
      tenantDayUsd: number;
      globalDayUsd: number;
      agentMinuteUsd: number;
      agentMinuteTokens: number;
    }
  | ChargeFailure;

type ReserveResult =
  | { ok: true; reservationId: string; remaining: unknown }
  | ChargeFailure;

const RESERVATION_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export class BudgetLedger implements DurableObject {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
    let result: unknown;
    try {
      switch (url.pathname) {
        case "/reserve":
          result = await this.reserve(body as unknown as ChargeBody);
          break;
        case "/topup":
          result = await this.topUp(body);
          break;
        case "/settle":
          result = await this.settle(
            String(body.reservationId ?? ""),
            numberOr(body.actualUsd, 0),
            numberOr(body.actualTokens, 0),
          );
          break;
        case "/release":
          result = await this.release(String(body.reservationId ?? ""));
          break;
        case "/kill":
          result = await this.setKill(body);
          break;
        case "/state":
          result = await this.stateSnapshot();
          break;
        default:
          result = { ok: false, kind: "deny", code: "not_found", message: "Unknown ledger route." };
      }
    } catch (error) {
      result = {
        ok: false,
        kind: "deny",
        code: "ledger_error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    return new Response(JSON.stringify(result), {
      headers: { "content-type": "application/json" },
    });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const entries = await this.state.storage.list<Reservation>({ prefix: "res:" });
    let keepAlarm = false;
    await this.state.storage.transaction(async (txn) => {
      for (const [key, reservation] of entries) {
        if (reservation.expiresAt > now) {
          keepAlarm = true;
          continue;
        }
        await this.applyDelta(txn, reservation, -reservation.amount, -(reservation.tokens ?? 0), now);
        await txn.delete(key);
      }
    });
    if (keepAlarm) await this.state.storage.setAlarm(now + 60_000);
  }

  private async reserve(body: ChargeBody): Promise<ReserveResult> {
    const now = Date.now();
    const amount = Math.max(0, body.amount);
    const tokens = Math.max(0, Math.floor(body.tokens ?? 0));
    const scope = body.scope === "global" ? "global" : "tenant";

    const result = await this.state.storage.transaction(async (txn): Promise<ReserveResult> => {
      const charged = await this.charge(txn, { ...body, amount, tokens, scope }, now);
      if (!charged.ok) return charged;

      const reservation: Reservation = {
        id: crypto.randomUUID(),
        amount: roundUsd(amount),
        tokens,
        agentId: body.agentId,
        taskId: body.taskId,
        scope,
        expiresAt: now + RESERVATION_TTL_MS,
      };
      await txn.put(`res:${reservation.id}`, reservation);

      return {
        ok: true,
        reservationId: reservation.id,
        remaining: {
          agentDayUsd: charged.agentDayUsd,
          tenantDayUsd: charged.tenantDayUsd,
          globalDayUsd: charged.globalDayUsd,
          agentMinuteUsd: charged.agentMinuteUsd,
          agentMinuteTokens: charged.agentMinuteTokens,
        },
      };
    });

    if (result.ok) {
      const alarm = await this.state.storage.getAlarm();
      if (alarm === null) await this.state.storage.setAlarm(now + 60_000);
    }
    return result;
  }

  /** Raise a reservation when a fallback lane costs more than the lane we first held. */
  private async topUp(body: Record<string, unknown>): Promise<ReserveResult> {
    const reservationId = String(body.reservationId ?? "");
    const extraUsd = Math.max(0, numberOr(body.extraUsd, 0));
    const extraTokens = Math.max(0, Math.floor(numberOr(body.extraTokens, 0)));
    const caps = body.caps as Caps | undefined;
    const now = Date.now();

    if (!caps) {
      return { ok: false, kind: "deny", code: "missing_caps", message: "A top-up needs caps." };
    }

    return this.state.storage.transaction(async (txn): Promise<ReserveResult> => {
      const reservation = await txn.get<Reservation>(`res:${reservationId}`);
      if (!reservation) {
        return { ok: false, kind: "deny", code: "reservation_missing", message: "That reservation has expired." };
      }

      const totalUsd = roundUsd(reservation.amount + extraUsd);
      if (totalUsd > caps.requestUsd) {
        return {
          ok: false,
          kind: "deny",
          code: "request_cap",
          message: `This request could cost $${totalUsd.toFixed(4)}, above the $${caps.requestUsd.toFixed(4)} per-request cap.`,
        };
      }
      if (extraUsd === 0 && extraTokens === 0) {
        return { ok: true, reservationId, remaining: {} };
      }

      const charged = await this.charge(
        txn,
        {
          tenantId: String(body.tenantId ?? ""),
          agentId: reservation.agentId,
          taskId: reservation.taskId,
          amount: extraUsd,
          tokens: extraTokens,
          caps,
          scope: reservation.scope,
          countRequest: false,
        },
        now,
      );
      if (!charged.ok) return charged;

      reservation.amount = totalUsd;
      reservation.tokens = (reservation.tokens ?? 0) + extraTokens;
      await txn.put(`res:${reservationId}`, reservation);

      return {
        ok: true,
        reservationId,
        remaining: {
          agentDayUsd: charged.agentDayUsd,
          tenantDayUsd: charged.tenantDayUsd,
          globalDayUsd: charged.globalDayUsd,
          agentMinuteUsd: charged.agentMinuteUsd,
          agentMinuteTokens: charged.agentMinuteTokens,
        },
      };
    });
  }

  /**
   * Check every cap and take the money and tokens out of the bucket.
   * A day, task or request cap is a hard stop. A full minute bucket is a throttle:
   * the caller waits or picks a cheaper lane, and the work still finishes.
   */
  private async charge(
    txn: DurableObjectTransaction,
    body: ChargeBody,
    now: number,
  ): Promise<ChargeResult> {
    const amount = Math.max(0, body.amount);
    const tokens = Math.max(0, Math.floor(body.tokens ?? 0));
    const caps = body.caps;
    const scope = body.scope === "global" ? "global" : "tenant";
    const countRequest = body.countRequest !== false;
    const limits = limitsOf(caps);

    if (await txn.get<boolean>("kill:global")) {
      return { ok: false, kind: "deny", code: "kill_switch", message: "The global kill switch is on." };
    }
    if (scope === "tenant") {
      if (await txn.get<boolean>("kill:tenant")) {
        return { ok: false, kind: "deny", code: "kill_switch", message: "This tenant is paused by the kill switch." };
      }
      if (await txn.get<boolean>(`kill:agent:${body.agentId}`)) {
        return { ok: false, kind: "deny", code: "kill_switch", message: "This agent is paused by the kill switch." };
      }
    }

    if (amount > caps.requestUsd) {
      return {
        ok: false,
        kind: "deny",
        code: "request_cap",
        message: `This request could cost $${amount.toFixed(4)}, above the $${caps.requestUsd.toFixed(4)} per-request cap.`,
      };
    }

    if (scope === "global") {
      const global = normalizeLedger(await txn.get<Ledger>("global"), now);
      if (global.dayUsd + amount > caps.globalDayUsd) {
        return {
          ok: false,
          kind: "deny",
          code: "global_day_cap",
          message: `Global daily cap reached: $${global.dayUsd.toFixed(4)} of $${caps.globalDayUsd.toFixed(4)}.`,
        };
      }
      global.dayUsd = roundUsd(global.dayUsd + amount);
      global.monthUsd = roundUsd(global.monthUsd + amount);
      if (countRequest) global.dayRequests += 1;
      await txn.put("global", global);
      return {
        ok: true,
        agentDayUsd: Math.max(0, caps.agentDayUsd),
        tenantDayUsd: Math.max(0, caps.tenantDayUsd),
        globalDayUsd: Math.max(0, caps.globalDayUsd - global.dayUsd),
        agentMinuteUsd: limits.usdPerMinute,
        agentMinuteTokens: limits.tokensPerMinute,
      };
    }

    const agent = normalizeLedger(await txn.get<Ledger>(`agent:${body.agentId}`), now);
    const tenant = normalizeLedger(await txn.get<Ledger>("tenant"), now);
    const taskUsd = agent.tasks[body.taskId] ?? 0;

    if (taskUsd + amount > caps.taskUsd) {
      return {
        ok: false,
        kind: "deny",
        code: "task_cap",
        message: `Task cap reached: $${taskUsd.toFixed(4)} of $${caps.taskUsd.toFixed(4)}. Start a new task id to keep working.`,
      };
    }
    if (agent.dayUsd + amount > caps.agentDayUsd) {
      return {
        ok: false,
        kind: "deny",
        code: "agent_day_cap",
        message: `Agent daily cap reached: $${agent.dayUsd.toFixed(4)} of $${caps.agentDayUsd.toFixed(4)}.`,
      };
    }
    if (countRequest && agent.dayRequests + 1 > caps.agentDayRequests) {
      return {
        ok: false,
        kind: "throttle",
        code: "agent_request_cap",
        message: `Agent daily request cap reached: ${agent.dayRequests} of ${caps.agentDayRequests}. The counter resets at 00:00 UTC.`,
        retryAfterMs: Math.max(1000, msUntilNextDay(now)),
      };
    }
    if (tenant.dayUsd + amount > caps.tenantDayUsd) {
      return {
        ok: false,
        kind: "deny",
        code: "tenant_day_cap",
        message: `Tenant daily cap reached: $${tenant.dayUsd.toFixed(4)} of $${caps.tenantDayUsd.toFixed(4)}.`,
      };
    }

    const bucket = refillBucket(agent.bucket ?? fullBucket(limits, now), limits, now);
    const waitMs = bucketWaitMs(bucket, limits, amount, tokens);

    if (waitMs < 0) {
      return {
        ok: false,
        kind: "deny",
        code: "agent_minute_cap",
        message: `One call needs $${amount.toFixed(4)} and ${tokens} tokens. That is above the limit of $${limits.usdPerMinute.toFixed(4)} and ${limits.tokensPerMinute} tokens per minute. Pick a cheaper lane or raise the cap.`,
      };
    }
    if (waitMs > 0) {
      const waitSecs = Math.max(1, Math.ceil(waitMs / 1000));
      const usedUsd = Math.max(0, limits.usdPerMinute - bucket.usd);
      return {
        ok: false,
        kind: "throttle",
        code: "agent_minute_cap",
        message: `This agent is spending too fast: $${usedUsd.toFixed(4)} in the last minute, cap $${limits.usdPerMinute.toFixed(4)}. Wait ${waitSecs} second${waitSecs === 1 ? "" : "s"} and retry.`,
        retryAfterMs: waitMs,
        availableUsd: bucket.usd,
        availableTokens: bucket.tokens,
      };
    }

    agent.bucket = takeBucket(bucket, amount, tokens);
    agent.dayUsd = roundUsd(agent.dayUsd + amount);
    agent.monthUsd = roundUsd(agent.monthUsd + amount);
    if (countRequest) agent.dayRequests += 1;
    agent.tasks[body.taskId] = roundUsd(taskUsd + amount);
    pruneTasks(agent.tasks);

    tenant.dayUsd = roundUsd(tenant.dayUsd + amount);
    tenant.monthUsd = roundUsd(tenant.monthUsd + amount);

    await txn.put("tenant", tenant);
    await txn.put(`agent:${body.agentId}`, agent);

    return {
      ok: true,
      agentDayUsd: Math.max(0, caps.agentDayUsd - agent.dayUsd),
      tenantDayUsd: Math.max(0, caps.tenantDayUsd - tenant.dayUsd),
      globalDayUsd: Math.max(0, caps.globalDayUsd),
      agentMinuteUsd: agent.bucket.usd,
      agentMinuteTokens: agent.bucket.tokens,
    };
  }

  private async settle(
    reservationId: string,
    actualUsd: number,
    actualTokens: number,
  ): Promise<{ ok: boolean; charged?: number }> {
    if (!reservationId) return { ok: false };
    const now = Date.now();
    return this.state.storage.transaction(async (txn) => {
      const reservation = await txn.get<Reservation>(`res:${reservationId}`);
      if (!reservation) return { ok: false };
      const deltaUsd = roundUsd(Math.max(0, actualUsd) - reservation.amount);
      const deltaTokens = Math.max(0, Math.floor(actualTokens)) - (reservation.tokens ?? 0);
      await this.applyDelta(txn, reservation, deltaUsd, deltaTokens, now);
      await txn.delete(`res:${reservationId}`);
      return { ok: true, charged: roundUsd(Math.max(0, actualUsd)) };
    });
  }

  private async release(reservationId: string): Promise<{ ok: boolean }> {
    if (!reservationId) return { ok: false };
    const now = Date.now();
    return this.state.storage.transaction(async (txn) => {
      const reservation = await txn.get<Reservation>(`res:${reservationId}`);
      if (!reservation) return { ok: false };
      await this.applyDelta(txn, reservation, -reservation.amount, -(reservation.tokens ?? 0), now);
      await txn.delete(`res:${reservationId}`);
      return { ok: true };
    });
  }

  private async applyDelta(
    txn: DurableObjectTransaction,
    reservation: Reservation,
    deltaUsd: number,
    deltaTokens: number,
    now: number,
  ): Promise<void> {
    if (reservation.scope === "global") {
      const global = normalizeLedger(await txn.get<Ledger>("global"), now);
      global.dayUsd = Math.max(0, roundUsd(global.dayUsd + deltaUsd));
      global.monthUsd = Math.max(0, roundUsd(global.monthUsd + deltaUsd));
      await txn.put("global", global);
      return;
    }

    const agent = normalizeLedger(await txn.get<Ledger>(`agent:${reservation.agentId}`), now);
    agent.dayUsd = Math.max(0, roundUsd(agent.dayUsd + deltaUsd));
    agent.monthUsd = Math.max(0, roundUsd(agent.monthUsd + deltaUsd));
    agent.bucket = adjustBucket(agent.bucket, -deltaUsd, -deltaTokens, now);
    if (reservation.taskId) {
      agent.tasks[reservation.taskId] = Math.max(0, roundUsd((agent.tasks[reservation.taskId] ?? 0) + deltaUsd));
    }
    await txn.put(`agent:${reservation.agentId}`, agent);

    const tenant = normalizeLedger(await txn.get<Ledger>("tenant"), now);
    tenant.dayUsd = Math.max(0, roundUsd(tenant.dayUsd + deltaUsd));
    tenant.monthUsd = Math.max(0, roundUsd(tenant.monthUsd + deltaUsd));
    await txn.put("tenant", tenant);
  }

  private async setKill(body: Record<string, unknown>): Promise<{ ok: boolean }> {
    const on = body.on === true;
    const scope = String(body.scope ?? "tenant");
    if (scope === "global") await this.state.storage.put("kill:global", on);
    else if (scope === "agent") await this.state.storage.put(`kill:agent:${String(body.agentId ?? "")}`, on);
    else await this.state.storage.put("kill:tenant", on);
    return { ok: true };
  }

  private async stateSnapshot(): Promise<unknown> {
    const agents = await this.state.storage.list<Ledger>({ prefix: "agent:" });
    const kills = await this.state.storage.list<boolean>({ prefix: "kill:" });
    const global = await this.state.storage.get<Ledger>("global");
    return {
      now: Date.now(),
      kills: Object.fromEntries(kills),
      global,
      agents: Object.fromEntries(agents),
    };
  }
}

function limitsOf(caps: Caps): BucketLimits {
  return {
    usdPerMinute: Math.max(0, caps.agentMinuteUsd),
    tokensPerMinute: Math.max(0, caps.agentMinuteTokens ?? 0),
  };
}

function msUntilNextDay(now: number): number {
  return DAY_MS - (now % DAY_MS);
}

function normalizeLedger(raw: Ledger | undefined, now: number): Ledger {
  const dayKey = isoDay(now);
  const monthKey = dayKey.slice(0, 7);
  const ledger: Ledger = {
    dayKey: raw?.dayKey ?? dayKey,
    dayUsd: raw?.dayUsd ?? 0,
    dayRequests: raw?.dayRequests ?? 0,
    monthKey: raw?.monthKey ?? monthKey,
    monthUsd: raw?.monthUsd ?? 0,
    bucket: raw?.bucket,
    tasks: raw?.tasks ?? {},
  };
  if (ledger.dayKey !== dayKey) {
    ledger.dayKey = dayKey;
    ledger.dayUsd = 0;
    ledger.dayRequests = 0;
  }
  if (ledger.monthKey !== monthKey) {
    ledger.monthKey = monthKey;
    ledger.monthUsd = 0;
  }
  return ledger;
}

function pruneTasks(tasks: Record<string, number>): void {
  const keys = Object.keys(tasks);
  if (keys.length <= 20) return;
  for (const key of keys.slice(0, keys.length - 20)) delete tasks[key];
}
