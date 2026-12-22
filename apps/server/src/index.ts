import http from "node:http";
import { loadEnv } from "./load-env.js";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { createDbHandle, getTableCounts, migrate, seedDataset, defaultDatasetDir } from "@twiggy/db";

async function main() {
  loadEnv();
  const config = loadConfig();
  const useNeon = Boolean(process.env.DATABASE_URL);
  const handle = await createDbHandle({
    databaseUrl: process.env.DATABASE_URL,
    pgliteDir: useNeon ? undefined : process.env.PGLITE_DIR ?? ".data/pglite",
  });

  await migrate(handle);

  let counts = await getTableCounts(handle);
  const shouldAutoSeed = process.env.AUTO_SEED !== "false";
  if (
    shouldAutoSeed &&
    (counts.restaurants < 120 || counts.dishes < 3000 || process.env.SEED_ON_BOOT === "always")
  ) {
    try {
      const summary = await seedDataset(handle, defaultDatasetDir());
      counts = await getTableCounts(handle);
      console.log(
        `[boot] seeded dataset: ${summary.restaurants} restaurants, ${summary.dishes} dishes, ${summary.intents} intents; injection-flagged venues: ${summary.injections_flagged.join(", ")}`,
      );
    } catch (error) {
      counts = await getTableCounts(handle);
      if (counts.restaurants < 120 || counts.dishes < 3000) throw error;
      console.warn(
        "[boot] seed threw but catalog is already present; continuing",
        error instanceof Error ? error.message : error,
      );
    }
  }

  const app = createApp({ handle, config });
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : config.port;
  config.port = actualPort;
  if (process.env.PORT === "0" && !process.env.PUBLIC_BASE_URL) {
    config.publicBaseUrl = `http://127.0.0.1:${actualPort}`;
  }

  console.log(
    JSON.stringify({
      service: "twiggy-genie-server",
      listening: `http://localhost:${actualPort}`,
      public_base_url: config.publicBaseUrl,
      mcp: `POST ${config.publicBaseUrl.replace(/\/+$/, "")}/mcp`,
      db_driver: handle.kind,
      counts,
      env: config.nodeEnv,
      gemini_configured: Boolean(config.geminiApiKey),
      agent_model: config.agentModel,
      judge_model: config.judgeModel,
    }),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[boot] ${signal} received, shutting down`);
    const force = setTimeout(() => {
      console.error("[boot] forced shutdown after timeout");
      process.exit(1);
    }, 8000);
    force.unref();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle.close().catch(() => undefined);
    clearTimeout(force);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("[boot] fatal:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
