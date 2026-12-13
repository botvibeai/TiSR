import type { Env, Policy } from "../types";

interface RecallInput {
  query: string;
  userId: string;
  agentId: string;
  sessionId: string;
}

interface RememberInput {
  userText: string;
  assistantText: string;
  userId: string;
  agentId: string;
  sessionId: string;
  tenantId: string;
}

export function wantsMemory(header: string | undefined, policy: Policy): boolean {
  if (header === "off") return false;
  if (header === "on") return true;
  return policy.memory === true;
}

export async function recallMemory(env: Env, input: RecallInput): Promise<string | null> {
  if (!env.MEM0_API_KEY) return null;
  const base = (env.MEM0_BASE_URL ?? "https://api.mem0.ai").replace(/\/$/, "");
  try {
    const response = await fetch(`${base}/v3/memories/search/`, {
      method: "POST",
      headers: {
        authorization: `Token ${env.MEM0_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query: input.query.slice(0, 1000),
        filters: { user_id: input.userId, agent_id: input.agentId },
        top_k: 5,
      }),
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      results?: Array<{ memory?: string; text?: string }>;
      memories?: Array<{ memory?: string; text?: string }>;
    };
    const items = data.results ?? data.memories ?? [];
    const lines = items
      .map((item) => item.memory ?? item.text)
      .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
      .slice(0, 5);
    if (!lines.length) return null;
    return lines.join("\n").slice(0, 2000);
  } catch {
    return null;
  }
}

export async function rememberTurn(env: Env, input: RememberInput): Promise<void> {
  if (!env.MEM0_API_KEY) return;
  if (input.userText.trim().length < 20 || input.assistantText.trim().length < 40) return;
  const base = (env.MEM0_BASE_URL ?? "https://api.mem0.ai").replace(/\/$/, "");
  try {
    await fetch(`${base}/v3/memories/add/`, {
      method: "POST",
      headers: {
        authorization: `Token ${env.MEM0_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messages: [
          { role: "user", content: input.userText.slice(0, 4000) },
          { role: "assistant", content: input.assistantText.slice(0, 4000) },
        ],
        user_id: input.userId,
        agent_id: input.agentId,
        run_id: input.sessionId,
        metadata: { source: "tisr", tenant_id: input.tenantId },
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Memory writes must never break a model response.
  }
}

export function injectMemory(
  messages: Array<Record<string, unknown>>,
  memory: string,
): Array<Record<string, unknown>> {
  const copy = messages.map((message) => ({ ...message }));
  const block = {
    role: "system",
    content: `Known facts from memory. Use them only when they are relevant to this task:\n${memory}`,
  };
  // Put the block next to the newest user turn, not after the leading system
  // messages. Then the cached prefix stays identical and the provider cache lives.
  const lastUser = copy.map((message) => message.role).lastIndexOf("user");
  const at = lastUser === copy.length - 1 ? lastUser : copy.length;
  copy.splice(at, 0, block);
  return copy;
}
