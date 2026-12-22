import { createDbHandle, migrate } from "../packages/db/src/client.js";
import { seedDataset, defaultDatasetDir } from "../packages/db/src/seed.js";

async function main() {
  const h = await createDbHandle({});
  try {
    await migrate(h);
    const s = await seedDataset(h, defaultDatasetDir());
    console.log("OK", JSON.stringify(s));
  } catch (e: unknown) {
    const err = e as { message?: string; stack?: string; cause?: { message?: string; cause?: unknown } };
    console.log("TAIL:", String(err?.message ?? e).slice(-1200));
    if (err?.cause) console.log("CAUSE:", String(err.cause.message ?? err.cause).slice(0, 1200));
  } finally {
    await h.close();
  }
}
main();
