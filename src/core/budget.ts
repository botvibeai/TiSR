import type { Caps, Env } from "../types";

export type BudgetResult =
  | { ok: true; reservationId: string; remaining: unknown }
  | { ok: false; code: string; message: string };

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
  input: { tenantId: string; agentId: string; taskId: string; amount: number; caps: Caps; scope: "tenant" | "global" },
): Promise<BudgetResult> {
  const result = (await ledgerCall(env, ledgerId, "/reserve", input as unknown as Record<string, unknown>)) as BudgetResult;
  return result;
}

export async function settle(env: Env, ledgerId: string, reservationId: string, actualUsd: number): Promise<void> {
  await ledgerCall(env, ledgerId, "/settle", { reservationId, actualUsd });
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
