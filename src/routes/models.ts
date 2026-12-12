import type { Context } from "hono";
import type { Env } from "../types";
import { authenticate } from "../core/auth";
import { laneAlias, laneUsable, loadLanes } from "../core/catalog";
import { RouterError } from "../core/errors";

export async function handleModels(c: Context<{ Bindings: Env }>): Promise<Response> {
  const auth = await authenticate(c.env, c.req.header("authorization"));
  if (!auth) {
    throw new RouterError(401, "invalid_api_key", "Missing or invalid API key.");
  }

  const lanes = (await loadLanes(c.env)).filter((lane) => laneUsable(c.env, lane));
  const created = Math.floor(Date.now() / 1000);
  const data = [
    { id: "tisr/auto", object: "model", created, owned_by: "tisr", tisr_kind: "virtual" },
    { id: "tisr/cheap", object: "model", created, owned_by: "tisr", tisr_kind: "virtual" },
    { id: "tisr/frontier", object: "model", created, owned_by: "tisr", tisr_kind: "virtual" },
    ...lanes.map((lane) => ({
      id: laneAlias(lane),
      object: "model",
      created: Math.floor(lane.updated_at / 1000),
      owned_by: lane.provider,
      tisr_lane: lane.id,
      tisr_quality: lane.quality,
      tisr_free: lane.free === 1,
      tisr_context: lane.context_tokens,
      tisr_max_output: lane.max_output_tokens,
      tisr_input_usd_per_mtok: lane.input_usd_per_mtok,
      tisr_output_usd_per_mtok: lane.output_usd_per_mtok,
    })),
  ];

  return c.json({ object: "list", data });
}
