import http from "node:http";
import { createDbHandle } from "@twiggy/db";
import { createApp } from "@twiggy/server/src/app.js";
import { loadConfig } from "@twiggy/server/src/config.js";

const GLOBAL_KEY = "__twiggyEmbeddedApiPromise__";

async function startEmbeddedApi(): Promise<string> {
  const handle = await createDbHandle({
    databaseUrl: process.env.DATABASE_URL,
    pgliteDir: process.env.DATABASE_URL ? undefined : process.env.PGLITE_DIR ?? ".data/pglite",
  });

  const config = loadConfig({
    ...process.env,
    PORT: "0",
    NODE_ENV: process.env.NODE_ENV ?? "production",
  } as NodeJS.ProcessEnv);

  const app = createApp({ handle, config, quiet: true });
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const loopback = `http://127.0.0.1:${port}`;
  config.port = port;
  // Keep internal chat -> MCP calls on loopback to avoid self-deadlock on serverless.
  config.publicBaseUrl = loopback;

  return loopback;
}

export async function resolveApiBase(): Promise<string> {
  const explicit = process.env.API_BASE_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  const g = globalThis as unknown as Record<string, Promise<string> | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = startEmbeddedApi().catch((error) => {
      delete g[GLOBAL_KEY];
      throw error;
    });
  }
  return g[GLOBAL_KEY]!;
}
