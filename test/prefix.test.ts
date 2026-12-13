import { describe, expect, it } from "vitest";
import { injectMemory } from "../src/core/memory";
import { prefixInfo, readPrefixLane, writePrefixLane } from "../src/core/prefix";
import type { Env } from "../src/types";

const system = {
  role: "system",
  content: "You are Hermes. Read files, run tests, and never invent a path.",
};
const tool = { type: "function", function: { name: "read_file" } };

describe("prefix cache", () => {
  it("gives the same hash for the same system block and tools", async () => {
    const turn1 = [system, { role: "user", content: "first" }];
    const turn2 = [
      system,
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "next" },
    ];
    const a = await prefixInfo(turn1, [tool]);
    const b = await prefixInfo(turn2, [tool]);
    expect(a.hash).toBe(b.hash);
  });

  it("changes the hash when the system block changes", async () => {
    const a = await prefixInfo([system], [tool]);
    const b = await prefixInfo([{ role: "system", content: "You are someone else." }], [tool]);
    expect(a.hash).not.toBe(b.hash);
  });

  it("changes the hash when the tools change", async () => {
    const a = await prefixInfo([system], [tool]);
    const b = await prefixInfo([system], [{ type: "function", function: { name: "write_file" } }]);
    expect(a.hash).not.toBe(b.hash);
  });

  it("counts the prefix tokens, not the whole prompt", async () => {
    const short = await prefixInfo(
      [{ role: "system", content: "Be brief." }, { role: "user", content: "x".repeat(4000) }],
      [],
    );
    const long = await prefixInfo(
      [{ role: "system", content: "y".repeat(4000) }, { role: "user", content: "hi" }],
      [],
    );
    expect(short.tokens).toBeLessThan(100);
    expect(long.tokens).toBeGreaterThan(500);
  });

  it("stores the lane for a prefix hash", async () => {
    const store = new Map<string, string>();
    const env = {
      CACHE: {
        get: async (key: string) => store.get(key) ?? null,
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
      },
    } as unknown as Env;
    await writePrefixLane(env, "abc", "free:two");
    expect(await readPrefixLane(env, "abc")).toBe("free:two");
    expect(await readPrefixLane(env, "other")).toBeNull();
  });

  it("keeps the system block first and puts memory next to the newest user turn", () => {
    const messages = [
      system,
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "what changed?" },
    ];
    const injected = injectMemory(messages, "The repo uses D1.");
    expect(injected[0]).toEqual(system);
    expect(injected[1]).toEqual(messages[1]);
    expect(injected[injected.length - 1].role).toBe("user");
    expect(injected[injected.length - 2].role).toBe("system");
    expect(String(injected[injected.length - 2].content)).toContain("The repo uses D1.");
  });
});
