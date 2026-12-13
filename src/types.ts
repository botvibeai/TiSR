export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  BUDGET: DurableObjectNamespace;
  SESSION: DurableObjectNamespace;

  CF_ACCOUNT_ID: string;
  AI_GATEWAY_ID: string;
  ROUTER_VERSION: string;
  TISR_USER_AGENT?: string;

  AI_GATEWAY_TOKEN?: string;
  ADMIN_TOKEN?: string;
  APINEX_API_KEY?: string;
  COMETAPI_API_KEY?: string;
  AIMLAPI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GOOGLE_AI_STUDIO_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  MEM0_API_KEY?: string;
  MEM0_BASE_URL?: string;

  DEFAULT_REQUEST_USD: string;
  DEFAULT_TASK_USD: string;
  DEFAULT_AGENT_DAY_USD: string;
  DEFAULT_TENANT_DAY_USD: string;
  DEFAULT_GLOBAL_DAY_USD: string;
  DEFAULT_AGENT_MINUTE_USD: string;
  DEFAULT_AGENT_MINUTE_TOKENS: string;
  DEFAULT_AGENT_DAY_REQUESTS: string;
  CACHE_TTL_SECONDS: string;
}

export type Transport = "gateway" | "direct";

export interface Lane {
  id: string;
  provider: string;
  model: string;
  transport: Transport;
  base_url: string | null;
  input_usd_per_mtok: number;
  output_usd_per_mtok: number;
  cached_input_usd_per_mtok: number | null;
  context_tokens: number;
  max_output_tokens: number;
  capabilities: string[];
  quality: number;
  tier: string;
  free: number;
  rpm_limit: number | null;
  enabled: number;
  zdr: number;
  price_note: string | null;
  updated_at: number;
}

export interface Caps {
  requestUsd: number;
  taskUsd: number;
  agentDayUsd: number;
  tenantDayUsd: number;
  globalDayUsd: number;
  agentMinuteUsd: number;
  /** Tokens per minute for one agent. 0 turns the token limit off. */
  agentMinuteTokens: number;
  agentDayRequests: number;
}

export interface AuthContext {
  keyId: string;
  tenantId: string;
  tenantName: string;
  agentId: string;
  agentName: string;
  tenantPolicy: Policy;
  agentPolicy: Policy;
}

export interface Policy {
  memory?: boolean;
  caps?: Partial<Caps>;
  allowedModels?: string[];
}
