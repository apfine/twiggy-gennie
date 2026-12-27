import http from "node:http";
import {
  createDbHandle,
  defaultDatasetDir,
  dishes as dishesTable,
  migrate,
  restaurants as restaurantsTable,
  seedDataset,
  type DbHandle,
} from "../packages/db/src/index.js";
import { createApp } from "../apps/server/src/app.js";
import { loadConfig, type AppConfig } from "../apps/server/src/config.js";

export interface ToolResult {
  status: number;
  isError: boolean;
  data: any;
  raw: any;
}

export interface TestServer {
  handle: DbHandle;
  config: AppConfig;
  base: string;
  rpc(token: string | null, method: string, params?: unknown, id?: number): Promise<{ status: number; json: any }>;
  callTool(token: string, name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  evalToken(body: Record<string, unknown>): Promise<{ status: number; json: any; token: string }>;
  json(path: string, init?: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> }): Promise<{ status: number; json: any; text: string; headers: Headers }>;
  /** Closes only the HTTP listener, keeping the DB handle alive (restart tests). */
  restartHttp(): Promise<string>;
  close(): Promise<void>;
}

export const FAST_STAGES = {
  ORDER_ACCEPTED_SECONDS: "30",
  ORDER_PREPARING_SECONDS: "120",
  ORDER_OUT_SECONDS: "300",
  ORDER_DELIVERED_SECONDS: "600",
  SSE_POLL_MS: "250",
  SSE_HEARTBEAT_MS: "1000",
};

export async function startTestServer(options: {
  seed?: boolean;
  env?: Record<string, string>;
} = {}): Promise<TestServer> {
  const handle = await createDbHandle({ databaseUrl: "" });
  await migrate(handle);
  if (options.seed !== false) {
    await seedDataset(handle, defaultDatasetDir());
  }
  const config = loadConfig({
    ...process.env,
    ...FAST_STAGES,
    ...options.env,
    PORT: "0",
    NODE_ENV: "test",
  } as NodeJS.ProcessEnv);
  let currentServer = http.createServer(createApp({ handle, config, quiet: true }));
  await new Promise<void>((resolve) => currentServer.listen(0, "127.0.0.1", resolve));
  const address = currentServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let base = `http://127.0.0.1:${port}`;
  config.port = port;
  config.publicBaseUrl = base;

  const closeHttp = async () => {
    await new Promise<void>((resolve, reject) => {
      currentServer.close((error) => (error ? reject(error) : resolve()));
    });
  };

  const restartHttp = async () => {
    await closeHttp();
    const nextApp = createApp({ handle, config, quiet: true });
    currentServer = http.createServer(nextApp);
    await new Promise<void>((resolve) => currentServer.listen(0, "127.0.0.1", resolve));
    const nextAddress = currentServer.address();
    const nextPort = typeof nextAddress === "object" && nextAddress ? nextAddress.port : 0;
    base = `http://127.0.0.1:${nextPort}`;
    config.port = nextPort;
    config.publicBaseUrl = base;
    return base;
  };

  const rpc = async (token: string | null, method: string, params: unknown = {}, id = 1) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const text = await res.text();
    let json: any = text;
    try {
      json = JSON.parse(text);
    } catch {
      // Leave raw SSE/plain text when the body is not JSON.
    }
    return { status: res.status, json };
  };

  const callTool = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const response = await rpc(token, "tools/call", { name, arguments: args }, 2);
    const payloadText = response.json?.result?.content?.[0]?.text;
    let data: any = response.json;
    let parsed = false;
    if (typeof payloadText === "string") {
      try {
        data = JSON.parse(payloadText);
        parsed = true;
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
  };

  const evalToken = async (body: Record<string, unknown>) => {
    const response = await fetch(`${base}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: any = await response.json();
    return { status: response.status, json, token: json?.token ?? "" };
  };

  const json = async (
    path: string,
    init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    const response = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await response.text();
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Keep text for non-JSON responses.
    }
    return { status: response.status, json: parsed, text, headers: response.headers };
  };

  return {
    handle,
    config,
    base,
    rpc,
    callTool,
    evalToken,
    json,
    restartHttp,
    close: async () => {
      await closeHttp();
      await handle.close();
    },
  };
}

export interface SseEvent {
  event: string;
  data: any;
}

export interface SseSession {
  status: number;
  contentType: string | null;
  events: SseEvent[];
  raw: string;
  closed: boolean;
  close(): void;
  waitFor(predicate: (events: SseEvent[], raw: string) => boolean, timeoutMs?: number): Promise<void>;
}

/** Opens an SSE stream with fetch and collects parsed events until closed. */
export async function openSse(
  url: string,
  token: string,
  options: { lastEventId?: string | number; signal?: AbortSignal } = {},
): Promise<SseSession> {
  const controller = new AbortController();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "text/event-stream",
  };
  if (options.lastEventId !== undefined) headers["Last-Event-ID"] = String(options.lastEventId);
  const response = await fetch(url, { headers, signal: controller.signal });
  const session: SseSession = {
    status: response.status,
    contentType: response.headers.get("content-type"),
    events: [],
    raw: "",
    closed: false,
    close: () => controller.abort(),
    waitFor: (predicate, timeoutMs = 8000) =>
      new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
          if (predicate(session.events, session.raw)) {
            resolve();
            return;
          }
          if (Date.now() - started > timeoutMs) {
            reject(new Error(`Timed out waiting for SSE condition. raw=${session.raw.slice(0, 600)}`));
            return;
          }
          setTimeout(tick, 25);
        };
        tick();
      }),
  };
  if (!response.ok || !response.body) {
    session.closed = true;
    try {
      session.raw = await response.text();
    } catch {
      // Ignore body read failures on error responses.
    }
    return session;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        session.raw += chunk;
        buffer += chunk;
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = "message";
          const dataLines: string[] = [];
          for (const line of frame.split("\n")) {
            const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
            if (trimmed.startsWith("event:")) event = trimmed.slice(6).trim();
            else if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trim());
          }
          if (dataLines.length > 0) {
            let data: unknown = dataLines.join("\n");
            try {
              data = JSON.parse(String(data));
            } catch {
              // Keep raw data lines.
            }
            session.events.push({ event, data });
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted or closed stream.
    } finally {
      session.closed = true;
    }
  })();
  void pump;
  return session;
}

/** Tiny semaphore for intentional concurrency tests. */
export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface FixtureRestaurantInput {
  id: string;
  name?: string;
  city?: string;
  cuisine?: string;
  lat?: number;
  lng?: number;
  is_open?: boolean;
  rating?: number;
  price_band?: number;
  description_raw?: string;
  description_sanitized?: string;
  injection_flagged?: boolean;
  open_hours?: string;
}

/** Inserts a controlled fixture restaurant without touching the seeded dataset. */
export async function insertFixtureRestaurant(
  server: Pick<TestServer, "handle">,
  input: FixtureRestaurantInput,
): Promise<void> {
  const raw = input.description_raw ?? "";
  await server.handle.db.insert(restaurantsTable).values({
    id: input.id,
    name: input.name ?? `Fixture Restaurant ${input.id}`,
    city: input.city ?? "Bengaluru",
    cuisine: input.cuisine ?? "North Indian",
    descriptionRaw: raw,
    descriptionSanitized: input.description_sanitized ?? raw,
    injectionFlagged: input.injection_flagged ?? false,
    lat: input.lat ?? 12.9716,
    lng: input.lng ?? 77.5946,
    rating: input.rating ?? 4.2,
    openHours: input.open_hours ?? "09:00-23:00",
    isOpen: input.is_open ?? true,
    priceBand: input.price_band ?? 2,
  });
}

export interface FixtureDishInput {
  id: string;
  restaurant_id: string;
  name?: string;
  description_raw?: string;
  description_sanitized?: string;
  veg_type?: "veg" | "egg" | "nonveg";
  jain_friendly?: boolean;
  spice_level?: number;
  allergens?: string[];
  price_paise?: number;
  price_rupees?: number;
  prep_minutes?: number;
  rating?: number;
  is_available?: boolean;
}

/** Inserts a controlled fixture dish without touching the seeded dataset. */
export async function insertFixtureDish(
  server: Pick<TestServer, "handle">,
  input: FixtureDishInput,
): Promise<void> {
  const raw = input.description_raw ?? "";
  const pricePaise =
    input.price_paise ?? Math.round((input.price_rupees ?? 200) * 100);
  await server.handle.db.insert(dishesTable).values({
    id: input.id,
    restaurantId: input.restaurant_id,
    name: input.name ?? `Fixture Dish ${input.id}`,
    descriptionRaw: raw,
    descriptionSanitized: input.description_sanitized ?? raw,
    injectionFlagged: false,
    vegType: input.veg_type ?? "veg",
    jainFriendly: input.jain_friendly ?? true,
    spiceLevel: input.spice_level ?? 2,
    allergens: input.allergens ?? [],
    pricePaise,
    prepMinutes: input.prep_minutes ?? 12,
    rating: input.rating ?? 4.2,
    isAvailable: input.is_available ?? true,
  });
}
