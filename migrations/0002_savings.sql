-- Savings meter.
--
-- baseline_usd: what the same tokens would cost on the priciest lane that could
--   serve the request. saved_usd (already in 0001) is baseline_usd minus cost_usd.
-- tokens_cached: input tokens the provider served from its own prompt cache.
--
-- Older rows keep 0 in both columns. They still count as spend, but add no savings.

ALTER TABLE requests ADD COLUMN baseline_usd REAL NOT NULL DEFAULT 0;
ALTER TABLE requests ADD COLUMN tokens_cached INTEGER NOT NULL DEFAULT 0;

-- idx_requests_agent_ts from 0001 already covers the agent filter.
CREATE INDEX IF NOT EXISTS idx_requests_tenant_ts ON requests(tenant_id, ts);
