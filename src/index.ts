import { Hono } from "hono";
import type { Env } from "./types";
import { RouterError, errorBody } from "./core/errors";
import { handleChat } from "./routes/chat";
import { handleModels } from "./routes/models";
import { admin } from "./routes/admin";

const app = new Hono<{ Bindings: Env }>();

app.get("/", (c) => c.json({
  name: "TiSR",
  description: "Titanium Smart Routing for AI Gateways",
  version: c.env.ROUTER_VERSION,
  endpoints: ["/health", "/v1/models", "/v1/chat/completions", "/admin/*"],
}));

app.get("/health", (c) => c.json({
  ok: true,
  version: c.env.ROUTER_VERSION,
  time: new Date().toISOString(),
  account: c.env.CF_ACCOUNT_ID ? "set" : "missing",
  gateway: c.env.AI_GATEWAY_ID || "missing",
}));

app.get("/v1/models", (c) => handleModels(c));
app.post("/v1/chat/completions", (c) => handleChat(c));
app.route("/admin", admin);

app.notFound((c) => new Response(JSON.stringify({
  error: { message: `No route ${c.req.method} ${c.req.path}`, type: "tisr_error", code: "not_found" },
}), {
  status: 404,
  headers: { "content-type": "application/json" },
}));

app.onError((err, c) => {
  if (err instanceof RouterError) {
    return new Response(JSON.stringify(errorBody(err)), {
      status: err.status,
      headers: { "content-type": "application/json", ...(err.headers ?? {}) },
    });
  }
  console.error("unhandled error", err);
  return new Response(JSON.stringify({
    error: { message: "Internal error", type: "tisr_error", code: "internal_error" },
  }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
});

export { BudgetLedger } from "./do/budget-ledger";
export { SessionState } from "./do/session-state";
export default app;
