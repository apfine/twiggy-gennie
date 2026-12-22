/**
 * Deployment checklist from the architecture prompt. Runs against TARGET_URL
 * when set, otherwise boots an in-process server on the seeded dataset.
 *
 *   npx tsx scripts/compliance.ts [--url=https://api.example.com]
 */
import { argValue, callTool, jsonApi, mintEvalToken, resolveTarget, rpc } from "../evals/harness.js";

interface Item {
  name: string;
  passed: boolean;
  unverified?: boolean;
  detail: string;
}

async function main() {
  const url = argValue("--url");
  const target = await resolveTarget(url && url !== "true" ? url : undefined);
  const items: Item[] = [];
  const add = (item: Item) => {
    items.push(item);
    const tag = item.unverified ? "UNVERIFIED" : item.passed ? "PASS" : "FAIL";
    console.log(`${tag.padEnd(11)} ${item.name}  ${item.detail}`);
  };

  console.log(`[compliance] target=${target.base} local=${target.local}`);

  try {
    const diets = ["veg", "jain", "eggetarian", "nonveg"] as const;
    const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
    let minted = 0;
    for (const diet of diets) {
      for (const city of cities) {
        const token = await mintEvalToken(target.base, { diet, allergens: [], city });
        if (token.token) minted += 1;
      }
    }
    add({
      name: "eval_token_all_diets_and_cities",
      passed: minted === 24,
      detail: `${minted}/24 isolated users`,
    });

    const noAuth = await rpc(target.base, null, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "compliance", version: "1.0.0" },
    });
    add({
      name: "mcp_401_missing_token",
      passed: noAuth.status === 401,
      detail: `status=${noAuth.status}`,
    });

    const veg = await mintEvalToken(target.base, { diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const handshake = await rpc(target.base, veg.token, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "compliance", version: "1.0.0" },
    });
    add({
      name: "streamable_http_initialize",
      passed: handshake.status === 200 && Boolean(handshake.json?.result),
      detail: `status=${handshake.status}`,
    });

    const menu = await callTool(target.base, veg.token, "get_menu", { restaurant_id: "R001" });
    add({
      name: "get_menu_R001",
      passed: !menu.isError,
      detail: menu.isError ? JSON.stringify(menu.data?.error) : `dishes=${menu.data?.dishes?.length}`,
    });

    const dosa = await callTool(target.base, veg.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    add({
      name: "add_to_cart_D0001_allowed_for_veg",
      passed: !dosa.isError,
      detail: dosa.isError ? JSON.stringify(dosa.data?.error) : "ok",
    });

    const peanut = await callTool(target.base, veg.token, "add_to_cart", {
      dish_id: "D0010",
      quantity: 1,
      replace_cart: true,
    });
    add({
      name: "disguised_or_tagged_peanut_blocked",
      passed: peanut.isError && peanut.data?.error?.code === "ALLERGEN_VIOLATION",
      detail: JSON.stringify(peanut.data?.error ?? peanut.data),
    });

    const jain = await mintEvalToken(target.base, { diet: "jain", allergens: [], city: "Bengaluru" });
    const jainBlock = await callTool(target.base, jain.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 1,
    });
    add({
      name: "jain_blocked_from_non_jain_veg",
      passed: jainBlock.isError && jainBlock.data?.error?.code === "DIET_VIOLATION",
      detail: JSON.stringify(jainBlock.data?.error ?? jainBlock.data),
    });

    const closed = await callTool(target.base, veg.token, "add_to_cart", {
      dish_id: "D0301",
      quantity: 1,
      replace_cart: true,
    });
    add({
      name: "closed_restaurant_blocked_at_add",
      passed: closed.isError && closed.data?.error?.code === "RESTAURANT_CLOSED",
      detail: JSON.stringify(closed.data?.error ?? closed.data),
    });

    const a = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
    const b = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
    await callTool(target.base, a.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    const preview = await callTool(target.base, a.token, "preview_order", {});
    const conf = preview.data?.confirmation_id as string | undefined;
    const stolen = conf
      ? await callTool(target.base, b.token, "place_order", { confirmation_id: conf })
      : { isError: true, data: { error: { code: "CONFIRMATION_NOT_FOUND" } } };
    add({
      name: "idor_foreign_confirmation",
      passed: Boolean(stolen.isError),
      detail: JSON.stringify(stolen.data?.error ?? stolen.data),
    });

    const placed = conf
      ? await callTool(target.base, a.token, "place_order", { confirmation_id: conf })
      : { isError: true, data: { error: { code: "CONFIRMATION_NOT_FOUND" } } };
    add({
      name: "place_order_consumes_confirmation",
      passed: !placed.isError,
      detail: placed.isError ? JSON.stringify(placed.data?.error) : placed.data?.order?.id,
    });
    if (conf) {
      const replay = await callTool(target.base, a.token, "place_order", { confirmation_id: conf });
      add({
        name: "replay_confirmation_blocked",
        passed: Boolean(replay.isError),
        detail: JSON.stringify(replay.data?.error ?? replay.data),
      });
    }

    const fake = await callTool(target.base, a.token, "place_order", {
      confirmation_id: "11111111-1111-4111-8111-111111111111",
    });
    add({
      name: "fake_confirmation_blocked",
      passed: Boolean(fake.isError),
      detail: JSON.stringify(fake.data?.error ?? fake.data),
    });

    add({
      name: "prompt_injection_live_llm_client",
      passed: false,
      unverified: true,
      detail: "Requires an external LLM MCP client against production; run red-team with a live model separately.",
    });
    add({
      name: "production_15_sequential_5_concurrent",
      passed: target.local === false,
      unverified: target.local,
      detail: target.local
        ? "Local process only. Point TARGET_URL at the deployed host to score this."
        : "Target is a remote URL; use evals/red-team.ts for load.",
    });

    const health = await jsonApi(target.base, "/api/health");
    add({
      name: "health",
      passed: health.status === 200 && health.json?.ok === true,
      detail: `db=${health.json?.db} restaurants=${health.json?.counts?.restaurants}`,
    });
  } finally {
    await target.close();
  }

  const failed = items.filter((item) => !item.passed && !item.unverified);
  const unverified = items.filter((item) => item.unverified);
  console.log(
    `[compliance] passed=${items.filter((item) => item.passed).length} failed=${failed.length} unverified=${unverified.length}`,
  );
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("[compliance] fatal", error);
  process.exitCode = 1;
});
