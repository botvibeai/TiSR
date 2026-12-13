import type { Caps, Env } from "../types";

export interface ReserveFailure {
  ok: false;
  code: string;
  kind: "throttle" | "deny";
  message: string;
  retryAfterMs?: number;
  availableUsd?: number;
  availableTokens?: number;
  /** The lane that could not be held. Used for the request log. */
  laneId?: string;
}

export type BudgetResult =
  | { ok: true; reservationId: string; remaining: unknown }
  | ReserveFailure;

export interface ReserveInput {
  tenantId: string;
  agentId: string;
  taskId: string;
  amount: number;
  tokens: number;
  caps: Caps;
  scope: "tenant" | "global";
}

export async function ledgerCall(
  env: Env,
  ledgerId: string,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const stub = env.BUDGET.get(env.BUDGET.idFromName(ledgerId));
  const response = await stub.fetch(`https://budget${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Ledger ${path} failed with ${response.status}`);
  }
  return response.json();
}

export async function reserve(
  env: Env,
  ledgerId: string,
  input: ReserveInput,
): Promise<BudgetResult> {
  const result = (await ledgerCall(env, ledgerId, "/reserve", input as unknown as Record<string, unknown>)) as BudgetResult;
  return result;
}

export async function topUp(
  env: Env,
  ledgerId: string,
  reservationId: string,
  extraUsd: number,
  extraTokens: number,
  caps: Caps,
): Promise<BudgetResult> {
  return (await ledgerCall(env, ledgerId, "/topup", {
    reservationId,
    extraUsd,
    extraTokens,
    caps,
  })) as BudgetResult;
}

export async function settle(
  env: Env,
  ledgerId: string,
  reservationId: string,
  actualUsd: number,
  actualTokens = 0,
): Promise<void> {
  await ledgerCall(env, ledgerId, "/settle", { reservationId, actualUsd, actualTokens });
}

export async function release(env: Env, ledgerId: string, reservationId: string): Promise<void> {
  await ledgerCall(env, ledgerId, "/release", { reservationId });
}

export async function sessionCall(
  env: Env,
  sessionId: string,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
  const response = await stub.fetch(`https://session${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Session ${path} failed with ${response.status}`);
  return response.json();
}
