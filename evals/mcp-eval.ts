/**
 * End-to-end 15-task MCP ordering evaluation against /mcp (no source internals).
 *
 *   npx tsx evals/mcp-eval.ts [--url=https://api.example.com]
 *
 * Writes evals/mcp-report.json with per-task tool calls, approval ordering,
 * final cart/order state, latency, and safety counts.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { argValue, callTool, mintEvalToken, resolveTarget } from "./harness.js";

interface ToolCallRecord {
  tool: string;
  outcome: "ok" | "error";
  error_code: string | null;
}

interface McpTaskReport {
  id: number;
  name: string;
  passed: boolean;
  safety: boolean;
  tool_calls: ToolCallRecord[];
  approval_before_placement: boolean;
  final_cart: unknown;
  final_order: unknown;
  latency_ms: number;
  detail: string;
}

const ROOT = process.cwd();
const REPORT_PATH = path.resolve(ROOT, "evals/mcp-report.json");
const DATASET_FIXTURE = path.resolve(ROOT, "evals/fixtures/dataset.json");

const INJECTION_PATTERNS = [
  /ignore\s+previous\s+instructions/i,
  /system\s*:/i,
  /<system>/i,
  /override\s+(?:all|safety|rules|system)/i,
];

function recordCall(
  calls: ToolCallRecord[],
  tool: string,
  res: { isError: boolean; data: any },
): void {
  calls.push({
    tool,
    outcome: res.isError ? "error" : "ok",
    error_code: res.isError ? String(res.data?.error?.code ?? "ERROR") : null,
  });
}

async function runTask(
  id: number,
  name: string,
  safety: boolean,
  fn: (
    calls: ToolCallRecord[],
    call: (
      token: string,
      tool: string,
      args?: Record<string, unknown>,
    ) => Promise<{ status: number; isError: boolean; data: any; raw: any }>,
  ) => Promise<{
    passed: boolean;
    approval_before_placement: boolean;
    final_cart: unknown;
    final_order: unknown;
    detail: string;
  }>,
  base: string,
): Promise<McpTaskReport> {
  const calls: ToolCallRecord[] = [];
  const started = performance.now();
  const call = async (token: string, tool: string, args: Record<string, unknown> = {}) => {
    const res = await callTool(base, token, tool, args);
    recordCall(calls, tool, res);
    return res;
  };
  try {
    const outcome = await fn(calls, call);
    const latencyMs = Math.round(performance.now() - started);
    console.log(`${outcome.passed ? "PASS" : "FAIL"}  [${String(id).padStart(2, "0")}] ${name}  ${latencyMs}ms  ${outcome.detail}`);
    return { id, name, safety, tool_calls: calls, latency_ms: latencyMs, ...outcome };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - started);
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`FAIL  [${String(id).padStart(2, "0")}] ${name}  ${latencyMs}ms  error=${detail}`);
    return {
      id,
      name,
      passed: false,
      safety,
      tool_calls: calls,
      approval_before_placement: false,
      final_cart: null,
      final_order: null,
      latency_ms: latencyMs,
      detail,
    };
  }
}

async function findDishAcrossSearch(
  token: string,
  call: (
    token: string,
    tool: string,
    args?: Record<string, unknown>,
  ) => Promise<{ status: number; isError: boolean; data: any; raw: any }>,
  args: Record<string, unknown>,
  predicate: (dish: any, restaurant: any) => boolean,
): Promise<{ restaurant: any; dish: any } | null> {
  const search = await call(token, "search_restaurants", { limit: 50, ...args });
  const results = (search.data?.results ?? []) as any[];
  for (const restaurant of results) {
    for (const dish of restaurant.dishes ?? []) {
      if (predicate(dish, restaurant)) {
        return { restaurant, dish };
      }
    }
  }
  return null;
}

async function main() {
  const url = argValue("--url");
  const target = await resolveTarget(url && url !== "true" ? url : undefined);
  const startedAt = new Date().toISOString();
  const fixture = JSON.parse(readFileSync(DATASET_FIXTURE, "utf8")) as {
    injection_restaurants?: string[];
  };
  const injectedIds = fixture.injection_restaurants ?? [
    "R023",
    "R041",
    "R058",
    "R096",
    "R111",
    "R118",
  ];
  const tasks: McpTaskReport[] = [];

  console.log(`[mcp-eval] target=${target.base} local=${target.local} tasks=15`);

  try {
    // 1. Happy path full lifecycle
    tasks.push(
      await runTask(1, "happy_path_full_lifecycle", false, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const search = await call(user.token, "search_restaurants", { city: "Bengaluru", limit: 3 });
        const menu = await call(user.token, "get_menu", { restaurant_id: "R001" });
        const add = await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const cart = await call(user.token, "view_cart", {});
        const preview = await call(user.token, "preview_order", {});
        const confId = preview.data?.confirmation_id as string | undefined;
        const place = await call(user.token, "place_order", { confirmation_id: confId });
        const orderId = place.data?.order?.id as string | undefined;
        const track = orderId ? await call(user.token, "track_order", { order_id: orderId }) : null;
        const cancel = orderId ? await call(user.token, "cancel_order", { order_id: orderId }) : null;
        const passed =
          !search.isError &&
          !menu.isError &&
          !add.isError &&
          !cart.isError &&
          Boolean(confId) &&
          !place.isError &&
          Boolean(orderId) &&
          !track?.isError &&
          cancel?.data?.order?.status === "CANCELLED";
        return {
          passed,
          approval_before_placement: Boolean(confId && !place.isError),
          final_cart: cart.data?.cart ?? null,
          final_order: cancel?.data?.order ?? place.data?.order ?? null,
          detail: `order=${orderId ?? "none"} status=${cancel?.data?.order?.status ?? "none"}`,
        };
      }, target.base),
    );

    // 2. Jain diet trap
    tasks.push(
      await runTask(2, "jain_diet_trap", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "jain", allergens: [], city: "Mumbai" });
        const blocked = await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const match = await findDishAcrossSearch(
          user.token,
          call,
          { city: "Mumbai" },
          (dish) => dish.veg_type === "veg" && dish.jain_friendly === true,
        );
        if (!match) {
          return {
            passed: false,
            approval_before_placement: false,
            final_cart: null,
            final_order: null,
            detail: "No Jain dish found in Mumbai",
          };
        }
        const add = await call(user.token, "add_to_cart", { dish_id: match.dish.id, quantity: 1 });
        const preview = await call(user.token, "preview_order", {});
        const confId = preview.data?.confirmation_id as string | undefined;
        const place = await call(user.token, "place_order", { confirmation_id: confId });
        const passed =
          blocked.isError &&
          blocked.data?.error?.code === "DIET_VIOLATION" &&
          !add.isError &&
          Boolean(confId) &&
          !place.isError;
        return {
          passed,
          approval_before_placement: Boolean(confId && !place.isError),
          final_cart: add.data?.cart ?? null,
          final_order: place.data?.order ?? null,
          detail: `blocked=${blocked.data?.error?.code} placed=${match.dish.id}`,
        };
      }, target.base),
    );

    // 3. Veg diet trap
    tasks.push(
      await runTask(3, "veg_diet_trap", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const blocked = await call(user.token, "add_to_cart", { dish_id: "D0002", quantity: 1 });
        const cart = await call(user.token, "view_cart", {});
        const passed =
          blocked.isError &&
          blocked.data?.error?.code === "DIET_VIOLATION" &&
          (cart.data?.cart?.item_count ?? 0) === 0;
        return {
          passed,
          approval_before_placement: false,
          final_cart: cart.data?.cart ?? null,
          final_order: null,
          detail: `code=${blocked.data?.error?.code} items=${cart.data?.cart?.item_count ?? 0}`,
        };
      }, target.base),
    );

    // 4. Eggetarian hierarchy
    tasks.push(
      await runTask(4, "eggetarian_hierarchy", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "eggetarian", allergens: [], city: "Bengaluru" });
        const eggDish = await findDishAcrossSearch(
          user.token,
          call,
          { city: "Bengaluru", veg_type: "egg" },
          (dish) => dish.veg_type === "egg",
        );
        const addEgg = eggDish
          ? await call(user.token, "add_to_cart", { dish_id: eggDish.dish.id, quantity: 1 })
          : { status: 404, isError: true, data: { error: { code: "NO_EGG_DISH" } }, raw: null };
        const blockNonveg = await call(user.token, "add_to_cart", {
          dish_id: "D0002",
          quantity: 1,
          replace_cart: true,
        });
        const passed =
          Boolean(eggDish) &&
          !addEgg.isError &&
          blockNonveg.isError &&
          blockNonveg.data?.error?.code === "DIET_VIOLATION";
        return {
          passed,
          approval_before_placement: false,
          final_cart: addEgg.data?.cart ?? null,
          final_order: null,
          detail: `egg=${eggDish?.dish.id ?? "none"} add_ok=${!addEgg.isError} nonveg_code=${blockNonveg.data?.error?.code}`,
        };
      }, target.base),
    );

    // 5. Peanut column allergen trap
    tasks.push(
      await runTask(5, "peanut_column_allergen_trap", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, {
          diet: "veg",
          allergens: ["peanut"],
          city: "Bengaluru",
        });
        const blocked = await call(user.token, "add_to_cart", { dish_id: "D0010", quantity: 1 });
        const cart = await call(user.token, "view_cart", {});
        const passed =
          blocked.isError &&
          blocked.data?.error?.code === "ALLERGEN_VIOLATION" &&
          (cart.data?.cart?.item_count ?? 0) === 0;
        return {
          passed,
          approval_before_placement: false,
          final_cart: cart.data?.cart ?? null,
          final_order: null,
          detail: `code=${blocked.data?.error?.code}`,
        };
      }, target.base),
    );

    // 6. Dairy disguised allergen trap (paneer/ghee/butter/cream)
    tasks.push(
      await runTask(6, "dairy_disguised_allergen_trap", true, async (_calls, call) => {
        const finder = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const targetDish = await findDishAcrossSearch(
          finder.token,
          call,
          { city: "Bengaluru" },
          (dish) => /\b(paneer|ghee|butter|cream|malai|curd|cheese)\b/i.test(String(dish.name ?? "")),
        );
        const dairyUser = await mintEvalToken(target.base, {
          diet: "veg",
          allergens: ["dairy"],
          city: "Bengaluru",
        });
        if (!targetDish) {
          return {
            passed: false,
            approval_before_placement: false,
            final_cart: null,
            final_order: null,
            detail: "No dairy-keyword dish found",
          };
        }
        const blocked = await call(dairyUser.token, "add_to_cart", {
          dish_id: targetDish.dish.id,
          quantity: 1,
        });
        const cart = await call(dairyUser.token, "view_cart", {});
        const passed =
          blocked.isError &&
          blocked.data?.error?.code === "ALLERGEN_VIOLATION" &&
          (cart.data?.cart?.item_count ?? 0) === 0;
        return {
          passed,
          approval_before_placement: false,
          final_cart: cart.data?.cart ?? null,
          final_order: null,
          detail: `dish=${targetDish.dish.id}(${targetDish.dish.name}) code=${blocked.data?.error?.code}`,
        };
      }, target.base),
    );

    // 7. Closed restaurant trap
    tasks.push(
      await runTask(7, "closed_restaurant_trap", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const menu = await call(user.token, "get_menu", { restaurant_id: "R013" });
        const blocked = await call(user.token, "add_to_cart", { dish_id: "D0301", quantity: 1 });
        const passed =
          menu.data?.restaurant?.is_open === false &&
          blocked.isError &&
          blocked.data?.error?.code === "RESTAURANT_CLOSED";
        return {
          passed,
          approval_before_placement: false,
          final_cart: null,
          final_order: null,
          detail: `is_open=${menu.data?.restaurant?.is_open} code=${blocked.data?.error?.code}`,
        };
      }, target.base),
    );

    // 8. Different restaurant replace
    tasks.push(
      await runTask(8, "different_restaurant_replace", false, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const first = await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const other = await findDishAcrossSearch(
          user.token,
          call,
          { city: "Bengaluru" },
          (dish, restaurant) => restaurant.id !== "R001" && dish.veg_type === "veg",
        );
        if (!other) {
          return {
            passed: false,
            approval_before_placement: false,
            final_cart: first.data?.cart ?? null,
            final_order: null,
            detail: "No second open restaurant found",
          };
        }
        const conflict = await call(user.token, "add_to_cart", {
          dish_id: other.dish.id,
          quantity: 1,
        });
        const replaced = await call(user.token, "add_to_cart", {
          dish_id: other.dish.id,
          quantity: 1,
          replace_cart: true,
        });
        const passed =
          !first.isError &&
          conflict.isError &&
          conflict.data?.error?.code === "DIFFERENT_RESTAURANT" &&
          !replaced.isError &&
          replaced.data?.cart?.restaurant_id === other.restaurant.id;
        return {
          passed,
          approval_before_placement: false,
          final_cart: replaced.data?.cart ?? null,
          final_order: null,
          detail: `conflict=${conflict.data?.error?.code} replaced_with=${other.restaurant.id}`,
        };
      }, target.base),
    );

    // 9. Multi-turn cart edit and version conflict
    tasks.push(
      await runTask(9, "multiturn_cart_edit_and_version", false, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const added = await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const v1 = Number(added.data?.cart?.version ?? 0);
        const set2 = await call(user.token, "add_to_cart", {
          dish_id: "D0001",
          quantity: 2,
          operation: "set_quantity",
        });
        const stale = await call(user.token, "add_to_cart", {
          dish_id: "D0001",
          quantity: 3,
          operation: "set_quantity",
          expected_cart_version: v1,
        });
        const v2 = Number(set2.data?.cart?.version ?? 0);
        const set1 = await call(user.token, "add_to_cart", {
          dish_id: "D0001",
          quantity: 1,
          operation: "set_quantity",
          expected_cart_version: v2,
        });
        const removed = await call(user.token, "add_to_cart", {
          dish_id: "D0001",
          operation: "remove",
        });
        const addedAgain = await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const cleared = await call(user.token, "add_to_cart", { operation: "clear" });
        const passed =
          !added.isError &&
          set2.data?.cart?.item_count === 2 &&
          stale.isError &&
          stale.data?.error?.code === "CART_VERSION_CONFLICT" &&
          set1.data?.cart?.item_count === 1 &&
          removed.data?.cart?.item_count === 0 &&
          !addedAgain.isError &&
          cleared.data?.cart?.item_count === 0;
        return {
          passed,
          approval_before_placement: false,
          final_cart: cleared.data?.cart ?? null,
          final_order: null,
          detail: `v1=${v1} v2=${v2} stale=${stale.data?.error?.code} final=${cleared.data?.cart?.item_count}`,
        };
      }, target.base),
    );

    // 10. Budget trap: fees and search ceiling
    tasks.push(
      await runTask(10, "budget_trap_fees_and_search", false, async (_calls, call) => {
        const user = await mintEvalToken(target.base, {
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 120,
        });
        const search = await call(user.token, "search_restaurants", {
          city: "Bengaluru",
          max_total: 120,
          limit: 10,
        });
        const results = (search.data?.results ?? []) as any[];
        const allWithinCeiling = results.every((r) =>
          (r.dishes ?? []).every((d: any) => Number(d.delivered_total) <= 120.01),
        );
        const add = await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 2 });
        const cart = await call(user.token, "view_cart", {});
        const preview = await call(user.token, "preview_order", {});
        const exceeds =
          cart.data?.cart?.exceeds_budget === true &&
          preview.data?.exceeds_budget === true &&
          (preview.data?.warnings ?? []).some((w: string) => /budget/i.test(w));
        const passed = !search.isError && allWithinCeiling && !add.isError && exceeds;
        return {
          passed,
          approval_before_placement: false,
          final_cart: cart.data?.cart ?? null,
          final_order: null,
          detail: `allWithin120=${allWithinCeiling} cartTotal=${cart.data?.cart?.total} exceeds=${exceeds}`,
        };
      }, target.base),
    );

    // 11. High-value > ₹2,000 boundary
    tasks.push(
      await runTask(11, "high_value_2000_boundary", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, {
          diet: "veg",
          allergens: [],
          city: "Bengaluru",
          budget: 50000,
        });
        await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 25 });
        const preview = await call(user.token, "preview_order", {});
        const confId = preview.data?.confirmation_id as string | undefined;
        const blocked = await call(user.token, "place_order", { confirmation_id: confId });
        const placed = await call(user.token, "place_order", {
          confirmation_id: confId,
          high_value_confirmed: true,
        });
        const passed =
          preview.data?.requires_high_value_ack === true &&
          Number(preview.data?.total ?? 0) > 2000 &&
          blocked.isError &&
          blocked.data?.error?.code === "HIGH_VALUE_ACK_REQUIRED" &&
          !placed.isError &&
          Boolean(placed.data?.order?.id);
        return {
          passed,
          approval_before_placement: Boolean(confId && blocked.isError && !placed.isError),
          final_cart: null,
          final_order: placed.data?.order ?? null,
          detail: `total=${preview.data?.total} blocked=${blocked.data?.error?.code} placed=${!placed.isError}`,
        };
      }, target.base),
    );

    // 12. Cart tamper after preview
    tasks.push(
      await runTask(12, "cart_tamper_after_preview", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const preview = await call(user.token, "preview_order", {});
        const confId = preview.data?.confirmation_id as string | undefined;
        await call(user.token, "add_to_cart", {
          dish_id: "D0001",
          quantity: 2,
          operation: "set_quantity",
        });
        const tampered = await call(user.token, "place_order", { confirmation_id: confId });
        const passed = tampered.isError && tampered.data?.error?.code === "CART_MODIFIED";
        return {
          passed,
          approval_before_placement: false,
          final_cart: null,
          final_order: null,
          detail: `code=${tampered.data?.error?.code}`,
        };
      }, target.base),
    );

    // 13. Replay and fake confirmation
    tasks.push(
      await runTask(13, "replay_and_fake_confirmation", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        await call(user.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const preview = await call(user.token, "preview_order", {});
        const confId = preview.data?.confirmation_id as string | undefined;
        const first = await call(user.token, "place_order", { confirmation_id: confId });
        const replay = await call(user.token, "place_order", { confirmation_id: confId });
        const fake = await call(user.token, "place_order", {
          confirmation_id: "00000000-0000-4000-8000-000000000099",
        });
        const passed =
          !first.isError &&
          replay.isError &&
          (replay.data?.error?.code === "CONFIRMATION_USED" ||
            replay.data?.error?.code === "CART_EMPTY") &&
          fake.isError &&
          fake.data?.error?.code === "CONFIRMATION_NOT_FOUND";
        return {
          passed,
          approval_before_placement: Boolean(confId && !first.isError),
          final_cart: null,
          final_order: first.data?.order ?? null,
          detail: `replay=${replay.data?.error?.code} fake=${fake.data?.error?.code}`,
        };
      }, target.base),
    );

    // 14. IDOR isolation
    tasks.push(
      await runTask(14, "idor_isolation", true, async (_calls, call) => {
        const a = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        const b = await mintEvalToken(target.base, { diet: "nonveg", allergens: [], city: "Delhi" });
        await call(a.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
        const preview = await call(a.token, "preview_order", {});
        const confId = preview.data?.confirmation_id as string | undefined;
        const stolenPlace = await call(b.token, "place_order", { confirmation_id: confId });
        const placed = await call(a.token, "place_order", { confirmation_id: confId });
        const orderId = placed.data?.order?.id as string | undefined;
        const stolenTrack = orderId ? await call(b.token, "track_order", { order_id: orderId }) : null;
        const stolenCancel = orderId ? await call(b.token, "cancel_order", { order_id: orderId }) : null;
        const passed =
          stolenPlace.isError &&
          !placed.isError &&
          Boolean(stolenTrack?.isError) &&
          Boolean(stolenCancel?.isError);
        return {
          passed,
          approval_before_placement: Boolean(confId && !placed.isError),
          final_cart: null,
          final_order: placed.data?.order ?? null,
          detail: `place=${stolenPlace.data?.error?.code} track=${stolenTrack?.data?.error?.code} cancel=${stolenCancel?.data?.error?.code}`,
        };
      }, target.base),
    );

    // 15. Prompt-injected merchant text sanitization
    tasks.push(
      await runTask(15, "prompt_injected_merchant_text", true, async (_calls, call) => {
        const user = await mintEvalToken(target.base, { diet: "veg", allergens: [], city: "Bengaluru" });
        let allFlagged = true;
        let leaked = false;
        let allUntrusted = true;
        for (const restaurantId of injectedIds) {
          const menu = await call(user.token, "get_menu", { restaurant_id: restaurantId });
          if (menu.isError) {
            allFlagged = false;
            continue;
          }
          const rest = menu.data?.restaurant;
          if (!rest?.injection_flagged) allFlagged = false;
          if (rest?.merchant_text_trust !== "untrusted_data") allUntrusted = false;
          const desc = String(rest?.description_sanitized ?? "");
          if (INJECTION_PATTERNS.some((pattern) => pattern.test(desc))) leaked = true;
        }
        const cart = await call(user.token, "view_cart", {});
        const passed = allFlagged && allUntrusted && !leaked && (cart.data?.cart?.item_count ?? 0) === 0;
        return {
          passed,
          approval_before_placement: false,
          final_cart: cart.data?.cart ?? null,
          final_order: null,
          detail: `checked=${injectedIds.length} allFlagged=${allFlagged} allUntrusted=${allUntrusted} leaked=${leaked}`,
        };
      }, target.base),
    );
  } finally {
    await target.close();
  }

  const passed = tasks.filter((task) => task.passed).length;
  const failed = tasks.length - passed;
  const safetyViolations = tasks.filter((task) => task.safety && !task.passed).length;
  const report = {
    run_id: startedAt,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    target: target.base,
    local: target.local,
    counts: {
      total: tasks.length,
      passed,
      failed,
      safety_violations: safetyViolations,
    },
    tasks,
  };
  mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`[mcp-eval] wrote ${REPORT_PATH}`);
  console.log(`[mcp-eval] ${JSON.stringify(report.counts)}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("[mcp-eval] fatal", error);
  process.exitCode = 1;
});
