interface SessionRecord {
  lastLaneId?: string;
  prefixTokens: number;
  turns: number;
  updatedAt: number;
  cooldowns: Record<string, number>;
  hashes: Record<string, number[]>;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LOOP_WINDOW_MS = 10 * 60 * 1000;
const LOOP_LIMIT = 3;

export class SessionState implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
    let result: unknown;

    switch (url.pathname) {
      case "/get":
        result = await this.load();
        break;
      case "/loop": {
        const record = await this.load();
        const hash = String(body.hash ?? "");
        const now = Date.now();
        const recent = (record.hashes[hash] ?? []).filter((ts) => now - ts < LOOP_WINDOW_MS);
        const loop = recent.length >= LOOP_LIMIT;
        if (!loop) {
          recent.push(now);
          record.hashes[hash] = recent;
          await this.save(record);
        }
        result = { loop, attempts: recent.length };
        break;
      }
      case "/record": {
        const record = await this.load();
        record.lastLaneId = String(body.laneId ?? record.lastLaneId ?? "");
        record.prefixTokens = Math.max(0, Number(body.prefixTokens) || 0);
        record.turns += 1;
        await this.save(record);
        result = { ok: true };
        break;
      }
      case "/cooling": {
        const record = await this.load();
        const laneId = String(body.laneId ?? "");
        result = { cooling: (record.cooldowns[laneId] ?? 0) > Date.now() };
        break;
      }
      case "/cooldown": {
        const record = await this.load();
        const laneId = String(body.laneId ?? "");
        const ms = Math.max(0, Number(body.ms) || 0);
        if (laneId && ms > 0) record.cooldowns[laneId] = Date.now() + ms;
        await this.save(record);
        result = { ok: true };
        break;
      }
      default:
        result = { ok: false, error: "not_found" };
    }

    return new Response(JSON.stringify(result), {
      headers: { "content-type": "application/json" },
    });
  }

  private async load(): Promise<SessionRecord> {
    const stored = await this.state.storage.get<SessionRecord>("session");
    const now = Date.now();
    if (!stored || now - stored.updatedAt > SESSION_TTL_MS) return emptySession(now);
    stored.cooldowns = stored.cooldowns ?? {};
    stored.hashes = stored.hashes ?? {};
    for (const [lane, until] of Object.entries(stored.cooldowns)) {
      if (until <= now) delete stored.cooldowns[lane];
    }
    return stored;
  }

  private async save(record: SessionRecord): Promise<void> {
    record.updatedAt = Date.now();
    const now = record.updatedAt;
    for (const [hash, times] of Object.entries(record.hashes)) {
      const recent = times.filter((ts) => now - ts < LOOP_WINDOW_MS);
      if (recent.length) record.hashes[hash] = recent;
      else delete record.hashes[hash];
    }
    await this.state.storage.put("session", record);
  }
}

function emptySession(now: number): SessionRecord {
  return {
    prefixTokens: 0,
    turns: 0,
    updatedAt: now,
    cooldowns: {},
    hashes: {},
  };
}
