import http from "node:http";
import { createDbHandle, defaultDatasetDir, getTableCounts, migrate, seedDataset } from "../packages/db/src/index.js";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig, type AppConfig } from "../apps/server/src/config.js";
import { loadEnv } from "../apps/server/src/load-env.js";

loadEnv();

export interface Target {
  base: string;
  config?: AppConfig;
  close: () => Promise<void>;
  local: boolean;
}

export function targetUrlFromEnv(): string | null {
  const raw =
    process.env.TARGET_URL ??
    process.env.EVAL_BASE_URL ??
    process.env.REDTEAM_URL ??
    process.env.COMPLIANCE_BASE_URL ??
    "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

export async function startLocalTarget(env: Record<string, string> = {}): Promise<Target> {
  const handle = await createDbHandle({});
  await migrate(handle);
  const existingCounts = await getTableCounts(handle);
  if (existingCounts.restaurants < 120 || existingCounts.dishes < 3000) {
    await seedDataset(handle, defaultDatasetDir());
  }
  const config = loadConfig({
    ...process.env,
    PORT: "0",
    NODE_ENV: process.env.NODE_ENV ?? "test",
    RATE_EVAL_TOKEN_MAX: "5000",
    RATE_AUTH_MAX: "5000",
    CHAT_ENGINE:
      process.env.CHAT_ENGINE ??
      (process.env.GEMINI_API_KEY?.trim() ? "gemini" : "rule_based"),
    SSE_POLL_MS: "250",
    SSE_HEARTBEAT_MS: "1000",
    ORDER_ACCEPTED_SECONDS: process.env.ORDER_ACCEPTED_SECONDS ?? "2",
    ORDER_PREPARING_SECONDS: process.env.ORDER_PREPARING_SECONDS ?? "6",
    ORDER_OUT_SECONDS: process.env.ORDER_OUT_SECONDS ?? "12",
    ORDER_DELIVERED_SECONDS: process.env.ORDER_DELIVERED_SECONDS ?? "18",
    ...env,
  } as NodeJS.ProcessEnv);
  const app = createApp({ handle, config, quiet: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  config.port = port;
  config.publicBaseUrl = base;
  return {
    base,
    config,
    local: true,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handle.close();
    },
  };
}

export async function resolveTarget(explicitUrl?: string): Promise<Target> {
  const url = (explicitUrl ?? targetUrlFromEnv())?.replace(/\/+$/, "");
  if (url) {
    return {
      base: url,
      local: false,
      close: async () => undefined,
    };
  }
  return startLocalTarget();
}

export async function rpc(
  base: string,
  token: string | null,
  method: string,
  params: unknown = {},
  id = 1,
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    // Leave raw body when the transport returns SSE or plain text.
  }
  return { status: response.status, json, text };
}

export async function callTool(
  base: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; isError: boolean; data: any; raw: any }> {
  const response = await rpc(base, token, "tools/call", { name, arguments: args }, 2);
  const payloadText = response.json?.result?.content?.[0]?.text;
  let data: any = response.json;
  if (typeof payloadText === "string") {
    try {
      data = JSON.parse(payloadText);
    } catch {
      data = payloadText;
    }
  }
  return {
    status: response.status,
    isError: Boolean(response.json?.result?.isError) || data?.ok === false,
    data,
    raw: response.json,
  };
}

export async function jsonApi(
  base: string,
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    // Keep text for SSE or empty bodies.
  }
  return { status: response.status, json, text, headers: response.headers };
}

export async function mintEvalToken(
  base: string,
  profile: Record<string, unknown>,
): Promise<{ token: string; userId: string; json: any; status: number }> {
  const response = await jsonApi(base, "/api/eval/token", { method: "POST", body: profile });
  return {
    status: response.status,
    json: response.json,
    token: response.json?.token ?? "",
    userId: response.json?.user_id ?? "",
  };
}

export function argValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === flag) return "true";
  }
  return undefined;
}
