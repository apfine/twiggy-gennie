import { existsSync } from "node:fs";
import path from "node:path";
import { createDbHandle, getTableCounts, migrate } from "./client.js";
import { defaultDatasetDir, seedDataset } from "./seed.js";

const envFile = path.resolve(process.cwd(), ".env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

async function main() {
  const handle = await createDbHandle({
    databaseUrl: process.env.DATABASE_URL,
    pgliteDir: process.env.DATABASE_URL ? undefined : process.env.PGLITE_DIR ?? ".data/pglite",
  });
  try {
    await migrate(handle);
    const summary = await seedDataset(handle, defaultDatasetDir());
    const counts = await getTableCounts(handle);
    console.log(
      JSON.stringify(
        {
          seeded: summary,
          counts,
          driver: handle.kind,
        },
        null,
        2,
      ),
    );
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error("seed failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
