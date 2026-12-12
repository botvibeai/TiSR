CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}',
  disabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id);

CREATE TABLE IF NOT EXISTS lanes (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  transport TEXT NOT NULL,
  base_url TEXT,
  input_usd_per_mtok REAL NOT NULL DEFAULT 0,
  output_usd_per_mtok REAL NOT NULL DEFAULT 0,
  cached_input_usd_per_mtok REAL,
  context_tokens INTEGER NOT NULL,
  max_output_tokens INTEGER NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '[]',
  quality INTEGER NOT NULL DEFAULT 1,
  tier TEXT NOT NULL DEFAULT 'cheap',
  free INTEGER NOT NULL DEFAULT 0,
  rpm_limit INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  zdr INTEGER NOT NULL DEFAULT 0,
  price_note TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  saved_usd REAL NOT NULL DEFAULT 0,
  cache_status TEXT NOT NULL DEFAULT 'none',
  status INTEGER NOT NULL DEFAULT 200,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  reason_json TEXT,
  error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS idx_requests_agent_ts ON requests(agent_id, ts);

INSERT OR IGNORE INTO lanes (
  id, provider, model, transport, base_url, input_usd_per_mtok, output_usd_per_mtok,
  cached_input_usd_per_mtok, context_tokens, max_output_tokens, capabilities, quality, tier,
  free, rpm_limit, enabled, zdr, price_note, updated_at
) VALUES
  ('cf:llama-3.1-8b', 'workers-ai', '@cf/meta/llama-3.1-8b-instruct', 'gateway', NULL, 0, 0, NULL,
   131072, 2048, '["json"]', 1, 'free', 1, NULL, 1, 0,
   'Workers AI free allocation: 10000 Neurons per day, then paid.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('cf:llama-3.3-70b', 'workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'gateway', NULL, 0, 0, NULL,
   24000, 4096, '["tools","json"]', 2, 'free', 1, NULL, 1, 0,
   'Workers AI free allocation: 10000 Neurons per day, then paid.', CAST(strftime('%s','now') AS INTEGER) * 1000),

  ('apinex:free/glm-5.3-flash', 'apinex', 'free/glm-5.3-flash', 'direct', NULL, 0, 0, NULL,
   1000000, 8192, '["tools","json","vision"]', 2, 'free', 1, 15, 1, 0,
   'Needs a $7 top-up and a daily check-in for the 25M free-token allowance. 15 RPM shared by the account.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('apinex:free/deepseek-v4.1-flash', 'apinex', 'free/deepseek-v4.1-flash', 'direct', NULL, 0, 0, NULL,
   1000000, 8192, '["tools","json","vision"]', 2, 'free', 1, 15, 1, 0,
   'Needs a $7 top-up and a daily check-in. 15 RPM shared by the account.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('apinex:free/gpt-6-luna', 'apinex', 'free/gpt-6-luna', 'direct', NULL, 0, 0, NULL,
   1000000, 8192, '["tools","json"]', 2, 'free', 1, 15, 1, 0,
   'Needs a $7 top-up and a daily check-in. 15 RPM shared by the account.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('apinex:free/qwen-3.8-max', 'apinex', 'free/qwen-3.8-max', 'direct', NULL, 0, 0, NULL,
   1000000, 8192, '["tools","json","vision"]', 2, 'free', 1, 15, 1, 0,
   'Needs a $7 top-up and a daily check-in. 15 RPM shared by the account.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('apinex:free/gemini-3.8-flash', 'apinex', 'free/gemini-3.8-flash', 'direct', NULL, 0, 0, NULL,
   1000000, 8192, '["tools","json","vision"]', 2, 'free', 1, 15, 1, 0,
   'Needs a $7 top-up and a daily check-in. 15 RPM shared by the account.', CAST(strftime('%s','now') AS INTEGER) * 1000),

  ('comet:glm-5.3-flash', 'comet', 'glm-5.3-flash', 'direct', NULL, 0.15, 0.500001, NULL,
   131072, 8192, '["tools","json","vision"]', 2, 'cheap', 0, NULL, 1, 0,
   'CometAPI catalog price, checked 2026-12-12. Context is conservative because the catalog left it blank.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('comet:gpt-5-nano', 'comet', 'gpt-5-nano', 'direct', NULL, 0.05, 0.4, NULL,
   400000, 128000, '["tools","json","vision","reasoning"]', 3, 'mid', 0, NULL, 1, 0,
   'CometAPI catalog price, checked 2026-12-12.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('comet:gpt-5-mini', 'comet', 'gpt-5-mini', 'direct', NULL, 0.25, 2, NULL,
   400000, 128000, '["tools","json","vision","reasoning"]', 4, 'mid', 0, NULL, 1, 0,
   'CometAPI catalog price, checked 2026-12-12.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('comet:gemini-3-flash', 'comet', 'gemini-3-flash', 'direct', NULL, 0.5, 3, NULL,
   1048576, 65536, '["tools","json","vision","reasoning"]', 4, 'frontier', 0, NULL, 1, 0,
   'CometAPI catalog price, checked 2026-12-12.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('comet:gpt-oss-20b-free', 'comet', 'gpt-oss-20b-free', 'direct', NULL, 0, 0, NULL,
   131072, 8192, '["json"]', 1, 'free', 1, NULL, 0, 0,
   'Free promo lane. Disabled until you confirm it is still free and its limits.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('comet:kimi-k2.5', 'comet', 'kimi-k2.5', 'direct', NULL, 0.6, 3, NULL,
   131072, 32768, '["tools","json"]', 3, 'frontier', 0, NULL, 0, 0,
   'Disabled until you confirm context and price for your workload.', CAST(strftime('%s','now') AS INTEGER) * 1000),

  ('aiml:openai/gpt-4o-mini', 'aiml', 'openai/gpt-4o-mini', 'direct', NULL, 0.15, 0.6, NULL,
   128000, 16384, '["tools","json","vision"]', 2, 'cheap', 0, NULL, 1, 0,
   'Official list price, not an AIML quote. Verify before heavy use.', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('aiml:openai/gpt-4.1-mini', 'aiml', 'openai/gpt-4.1-mini', 'direct', NULL, 0.4, 1.6, NULL,
   1000000, 32768, '["tools","json","vision"]', 3, 'mid', 0, NULL, 1, 0,
   'Official list price, not an AIML quote. Verify before heavy use.', CAST(strftime('%s','now') AS INTEGER) * 1000);
