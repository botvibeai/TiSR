import type { Caps, Env } from "../types";
import { isoDay, numberOr, roundUsd } from "../core/util";

interface Ledger {
  dayKey: string;
  dayUsd: number;
  dayRequests: number;
  monthKey: string;
  monthUsd: number;
  minuteKey: string;
  minuteUsd: number;
  tasks: Record<string, number>;
}

interface Reservation {
  id: string;
  amount: number;
  agentId: string;
  taskId: string;
  scope: "tenant" | "global";
  expiresAt: number;
}

interface ReserveBody {
  tenantId: string;
  agentId: string;
  taskId: string;
  amount: number;
  caps: Caps;
  scope: "tenant" | "global";
}

type ReserveResult =
  | { ok: true; reservationId: string; remaining: { agentDayUsd: number; tenantDayUsd: number; globalDayUsd: number } }
  | { ok: false; code: string; message: string };

const RESERVATION_TTL_MS = 10 * 60 * 1000;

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
          result = await this.reserve(body as unknown as ReserveBody);
          break;
        case "/settle":
          result = await this.settle(String(body.reservationId ?? ""), numberOr(body.actualUsd, 0));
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
          result = { ok: false, code: "not_found", message: "Unknown ledger route." };
      }
    } catch (error) {
      result = { ok: false, code: "ledger_error", message: error instanceof Error ? error.message : String(error) };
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
        await this.applyDelta(txn, reservation, -reservation.amount, now);
        await txn.delete(key);
      }
    });
    if (keepAlarm) await this.state.storage.setAlarm(now + 60_000);
  }

  private async reserve(body: ReserveBody): Promise<ReserveResult> {
    const now = Date.now();
    const amount = Math.max(0, body.amount);
    const caps = body.caps;
    const scope = body.scope === "global" ? "global" : "tenant";

    const result = await this.state.storage.transaction(async (txn): Promise<ReserveResult> => {
      if (await txn.get<boolean>("kill:global")) {
        return { ok: false, code: "kill_switch", message: "The global kill switch is on." };
      }
      if (scope === "tenant") {
        if (await txn.get<boolean>("kill:tenant")) {
          return { ok: false, code: "kill_switch", message: "This tenant is paused by the kill switch." };
        }
        if (await txn.get<boolean>(`kill:agent:${body.agentId}`)) {
          return { ok: false, code: "kill_switch", message: "This agent is paused by the kill switch." };
        }
      }

      if (amount > caps.requestUsd) {
        return {
          ok: false,
          code: "request_cap",
          message: `This request could cost $${amount.toFixed(4)}, above the $${caps.requestUsd.toFixed(4)} per-request cap.`,
        };
      }

      const tenant = normalizeLedger(await txn.get<Ledger>("tenant"), now);
      const agent = normalizeLedger(await txn.get<Ledger>(`agent:${body.agentId}`), now);
      const global = normalizeLedger(await txn.get<Ledger>("global"), now);

      if (scope === "global") {
        if (global.dayUsd + amount > caps.globalDayUsd) {
          return {
            ok: false,
            code: "global_day_cap",
            message: `Global daily cap reached: $${global.dayUsd.toFixed(4)} of $${caps.globalDayUsd.toFixed(4)}.`,
          };
        }
        global.dayUsd = roundUsd(global.dayUsd + amount);
        global.monthUsd = roundUsd(global.monthUsd + amount);
        global.dayRequests += 1;
        const reservation = newReservation(body, scope, amount, now);
        await txn.put("global", global);
        await txn.put(`res:${reservation.id}`, reservation);
        return {
          ok: true,
          reservationId: reservation.id,
          remaining: {
            agentDayUsd: caps.agentDayUsd,
            tenantDayUsd: caps.tenantDayUsd,
            globalDayUsd: Math.max(0, caps.globalDayUsd - global.dayUsd),
          },
        };
      }

      const taskUsd = agent.tasks[body.taskId] ?? 0;

      if (amount > 0 && agent.minuteUsd + amount > caps.agentMinuteUsd) {
        return {
          ok: false,
          code: "agent_minute_cap",
          message: `This agent is spending too fast: $${agent.minuteUsd.toFixed(4)} this minute, cap $${caps.agentMinuteUsd.toFixed(4)}.`,
        };
      }
      if (taskUsd + amount > caps.taskUsd) {
        return {
          ok: false,
          code: "task_cap",
          message: `Task cap reached: $${taskUsd.toFixed(4)} of $${caps.taskUsd.toFixed(4)}.`,
        };
      }
      if (agent.dayUsd + amount > caps.agentDayUsd) {
        return {
          ok: false,
          code: "agent_day_cap",
          message: `Agent daily cap reached: $${agent.dayUsd.toFixed(4)} of $${caps.agentDayUsd.toFixed(4)}.`,
        };
      }
      if (agent.dayRequests + 1 > caps.agentDayRequests) {
        return {
          ok: false,
          code: "agent_request_cap",
          message: `Agent daily request cap reached: ${agent.dayRequests} of ${caps.agentDayRequests}.`,
        };
      }
      if (tenant.dayUsd + amount > caps.tenantDayUsd) {
        return {
          ok: false,
          code: "tenant_day_cap",
          message: `Tenant daily cap reached: $${tenant.dayUsd.toFixed(4)} of $${caps.tenantDayUsd.toFixed(4)}.`,
        };
      }

      agent.dayUsd = roundUsd(agent.dayUsd + amount);
      agent.monthUsd = roundUsd(agent.monthUsd + amount);
      agent.minuteUsd = roundUsd(agent.minuteUsd + amount);
      agent.dayRequests += 1;
      agent.tasks[body.taskId] = roundUsd(taskUsd + amount);
      pruneTasks(agent.tasks);

      tenant.dayUsd = roundUsd(tenant.dayUsd + amount);
      tenant.monthUsd = roundUsd(tenant.monthUsd + amount);

      const reservation = newReservation(body, scope, amount, now);
      await txn.put("tenant", tenant);
      await txn.put(`agent:${body.agentId}`, agent);
      await txn.put(`res:${reservation.id}`, reservation);

      return {
        ok: true,
        reservationId: reservation.id,
        remaining: {
          agentDayUsd: Math.max(0, caps.agentDayUsd - agent.dayUsd),
          tenantDayUsd: Math.max(0, caps.tenantDayUsd - tenant.dayUsd),
          globalDayUsd: caps.globalDayUsd,
        },
      };
    });

    if (result.ok) {
      const alarm = await this.state.storage.getAlarm();
      if (alarm === null) await this.state.storage.setAlarm(now + 60_000);
    }
    return result;
  }

  private async settle(reservationId: string, actualUsd: number): Promise<{ ok: boolean; charged?: number }> {
    if (!reservationId) return { ok: false };
    const now = Date.now();
    return this.state.storage.transaction(async (txn) => {
      const reservation = await txn.get<Reservation>(`res:${reservationId}`);
      if (!reservation) return { ok: false };
      const delta = roundUsd(Math.max(0, actualUsd) - reservation.amount);
      await this.applyDelta(txn, reservation, delta, now);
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
      await this.applyDelta(txn, reservation, -reservation.amount, now);
      await txn.delete(`res:${reservationId}`);
      return { ok: true };
    });
  }

  private async applyDelta(
    txn: DurableObjectTransaction,
    reservation: Reservation,
    delta: number,
    now: number,
  ): Promise<void> {
    if (reservation.scope === "global") {
      const global = normalizeLedger(await txn.get<Ledger>("global"), now);
      global.dayUsd = Math.max(0, roundUsd(global.dayUsd + delta));
      global.monthUsd = Math.max(0, roundUsd(global.monthUsd + delta));
      await txn.put("global", global);
      return;
    }

    const agent = normalizeLedger(await txn.get<Ledger>(`agent:${reservation.agentId}`), now);
    agent.dayUsd = Math.max(0, roundUsd(agent.dayUsd + delta));
    agent.monthUsd = Math.max(0, roundUsd(agent.monthUsd + delta));
    agent.minuteUsd = Math.max(0, roundUsd(agent.minuteUsd + delta));
    if (reservation.taskId) {
      agent.tasks[reservation.taskId] = Math.max(0, roundUsd((agent.tasks[reservation.taskId] ?? 0) + delta));
    }
    await txn.put(`agent:${reservation.agentId}`, agent);

    const tenant = normalizeLedger(await txn.get<Ledger>("tenant"), now);
    tenant.dayUsd = Math.max(0, roundUsd(tenant.dayUsd + delta));
    tenant.monthUsd = Math.max(0, roundUsd(tenant.monthUsd + delta));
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

function newReservation(body: ReserveBody, scope: "tenant" | "global", amount: number, now: number): Reservation {
  return {
    id: crypto.randomUUID(),
    amount,
    agentId: body.agentId,
    taskId: body.taskId,
    scope,
    expiresAt: now + RESERVATION_TTL_MS,
  };
}

function normalizeLedger(raw: Ledger | undefined, now: number): Ledger {
  const dayKey = isoDay(now);
  const monthKey = dayKey.slice(0, 7);
  const minuteKey = String(Math.floor(now / 60_000));
  const ledger: Ledger = raw ?? {
    dayKey,
    dayUsd: 0,
    dayRequests: 0,
    monthKey,
    monthUsd: 0,
    minuteKey,
    minuteUsd: 0,
    tasks: {},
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
  if (ledger.minuteKey !== minuteKey) {
    ledger.minuteKey = minuteKey;
    ledger.minuteUsd = 0;
  }
  ledger.tasks = ledger.tasks ?? {};
  return ledger;
}

function pruneTasks(tasks: Record<string, number>): void {
  const keys = Object.keys(tasks);
  if (keys.length <= 20) return;
  for (const key of keys.slice(0, keys.length - 20)) delete tasks[key];
}
