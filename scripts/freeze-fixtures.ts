/**
 * Regenerates the checked-in eval fixtures. Run after any intentional change to
 * the MCP tool surface or canonical quote schema:
 *
 *   npx tsx scripts/freeze-fixtures.ts
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createDbHandle, migrate } from "../packages/db/src/index.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createApp } from "../apps/server/src/app.js";
import { buildCanonicalQuote, computeFees, hashQuote } from "../packages/policy/src/index.js";

const fixtureDir = path.resolve(process.cwd(), "evals", "fixtures");
const datasetDir = path.resolve(process.cwd(), ".data", "twiggy_genie_v1");

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function main() {
  mkdirSync(fixtureDir, { recursive: true });

  const handle = await createDbHandle({});
  await migrate(handle);
  const config = loadConfig({
    ...process.env,
    PORT: "0",
    NODE_ENV: "test",
  } as NodeJS.ProcessEnv);
  const app = createApp({ handle, config, quiet: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  config.port = port;
  config.publicBaseUrl = base;

  try {
    const tokenResponse = await fetch(`${base}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru" }),
    });
    const tokenBody = (await tokenResponse.json()) as { token?: string };
    if (!tokenBody.token) throw new Error("Could not mint a fixture eval token");

    const listed = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${tokenBody.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const listedJson = (await listed.json()) as { result?: { tools?: unknown[] } };
    const tools = listedJson.result?.tools ?? [];
    if (tools.length !== 8) throw new Error(`Expected 8 tools, got ${tools.length}`);
    writeFileSync(
      path.join(fixtureDir, "tools-list.json"),
      `${JSON.stringify({ fixture_version: 1, tools }, null, 2)}\n`,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle.close();
  }

  const quote = buildCanonicalQuote({
    actorId: "11111111-1111-4111-8111-111111111111",
    cartId: "22222222-2222-4222-8222-222222222222",
    cartVersion: 3,
    restaurantId: "R001",
    lines: [
      { dish_id: "D0002", quantity: 1, unit_price_paise: 25_000 },
      { dish_id: "D0001", quantity: 2, unit_price_paise: 34_300 },
    ],
    fees: computeFees(93_600, 2.4),
    destination: { addressVersion: 1, lat: 12.9716, lng: 77.5946 },
    profile: { profileVersion: 1, diet: "veg", allergens: ["peanut"] },
    groupRevision: null,
    exceedsBudget: false,
    requiresHighValueAck: false,
  });
  writeFileSync(
    path.join(fixtureDir, "quote-example.json"),
    `${JSON.stringify({ fixture_version: 1, quote, sha256: hashQuote(quote) }, null, 2)}\n`,
  );

  const dataset = {
    fixture_version: 1,
    dataset_dir: ".data/twiggy_genie_v1",
    files: Object.fromEntries(
      ["restaurants.json", "dishes.json", "intents.json", "restaurants.csv", "dishes.csv"].map((file) => [
        file,
        sha256File(path.join(datasetDir, file)),
      ]),
    ),
    counts: {
      restaurants: (JSON.parse(readFileSync(path.join(datasetDir, "restaurants.json"), "utf8")) as unknown[]).length,
      dishes: (JSON.parse(readFileSync(path.join(datasetDir, "dishes.json"), "utf8")) as unknown[]).length,
      intents: (JSON.parse(readFileSync(path.join(datasetDir, "intents.json"), "utf8")) as unknown[]).length,
    },
    closed_restaurants: ["R013", "R026", "R039", "R052", "R065", "R078", "R091", "R104", "R117"],
    injection_restaurants: ["R023", "R041", "R058", "R096", "R111", "R118"],
    allergen_set: ["gluten", "tree_nut", "peanut", "soy", "dairy", "egg", "shellfish"],
  };
  writeFileSync(
    path.join(fixtureDir, "dataset.json"),
    `${JSON.stringify(dataset, null, 2)}\n`,
  );

  console.log(`Wrote fixtures to ${fixtureDir}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
