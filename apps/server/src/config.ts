export interface OrderStageSeconds {
  accepted: number;
  preparing: number;
  outForDelivery: number;
  delivered: number;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  /** Base URL external clients can reach /mcp on (used by chat's MCP client). */
  publicBaseUrl: string;
  webOrigin: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  geminiApiKey: string | null;
  agentModel: string;
  judgeModel: string;
  orderStages: OrderStageSeconds;
  tokenTtlHours: number;
  evalTokenTtlHours: number;
  ssePollMs: number;
  sseHeartbeatMs: number;
  rateLimit: {
    windowMs: number;
    evalTokenMax: number;
    authMax: number;
  };
}

const DEFAULT_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = toInt(env.PORT, 8787);
  const webOrigin = env.WEB_ORIGIN ?? "http://localhost:3000";
  const publicBaseUrl = env.PUBLIC_BASE_URL ?? `http://localhost:${port}`;
  const allowedHosts = splitList(env.ALLOWED_HOSTS);
  const allowedOrigins = splitList(env.ALLOWED_ORIGINS);

  try {
    const parsed = new URL(publicBaseUrl);
    if (parsed.hostname) allowedHosts.push(parsed.hostname);
  } catch {
    // Invalid PUBLIC_BASE_URL is reported by the health endpoint; keep defaults.
  }

  return {
    port,
    nodeEnv: env.NODE_ENV ?? "development",
    publicBaseUrl,
    webOrigin,
    allowedHosts: [...new Set([...DEFAULT_HOSTS, ...allowedHosts])],
    allowedOrigins: [...new Set([webOrigin, "http://localhost:3000", "http://127.0.0.1:3000", ...allowedOrigins])],
    geminiApiKey: env.GEMINI_API_KEY?.trim() ? env.GEMINI_API_KEY.trim() : null,
    agentModel: env.AGENT_MODEL ?? "gemini-helium",
    judgeModel: env.JUDGE_MODEL ?? "gemini-decision-2",
    orderStages: {
      accepted: toInt(env.ORDER_ACCEPTED_SECONDS, 30),
      preparing: toInt(env.ORDER_PREPARING_SECONDS, 120),
      outForDelivery: toInt(env.ORDER_OUT_SECONDS, 300),
      delivered: toInt(env.ORDER_DELIVERED_SECONDS, 600),
    },
    tokenTtlHours: toInt(env.TOKEN_TTL_HOURS, 24 * 14),
    evalTokenTtlHours: toInt(env.EVAL_TOKEN_TTL_HOURS, 12),
    ssePollMs: toInt(env.SSE_POLL_MS, 1000),
    sseHeartbeatMs: toInt(env.SSE_HEARTBEAT_MS, 15000),
    rateLimit: {
      windowMs: toInt(env.RATE_WINDOW_MS, 60_000),
      evalTokenMax: toInt(env.RATE_EVAL_TOKEN_MAX, 120),
      authMax: toInt(env.RATE_AUTH_MAX, 60),
    },
  };
}
