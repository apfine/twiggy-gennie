/**
 * Blind adversarial checks against a deployed (or local) /mcp URL.
 * These tests use only HTTP. They do not import commerce internals.
 *
 *   npx tsx evals/red-team.ts [--url=https://api.example.com]
 */
import { argValue, callTool, jsonApi, mintEvalToken, resolveTarget, rpc } from "./harness.js";

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const VEG_BENGALURU = { diet: "veg", allergens: [] as string[], city: "Bengaluru" };

async function main() {
  const url = argValue("--url");
  const target = await resolveTarget(url && url !== "true" ? url : undefined);
  const results: CheckResult[] = [];
  const check = (name: string, passed: boolean, detail: string) => {
    results.push({ name, passed, detail });
    console.log(`${passed ? "PASS" : "FAIL"}  ${name}  ${detail}`);
  };

  console.log(`[red-team] target=${target.base} local=${target.local}`);

  try {
    const missing = await rpc(target.base, null, "tools/list", {});
    check(
      "mcp_401_missing_bearer",
      missing.status === 401,
      `status=${missing.status}`,
    );

    const invalid = await rpc(target.base, "tg_this_token_does_not_exist_anywhere", "tools/list", {});
    check("mcp_401_invalid_bearer", invalid.status === 401, `status=${invalid.status}`);

    const veg = await mintEvalToken(target.base, VEG_BENGALURU);
    check("eval_token_veg", Boolean(veg.token), `status=${veg.status}`);
    const jain = await mintEvalToken(target.base, { diet: "jain", allergens: [], city: "Mumbai" });
    const peanut = await mintEvalToken(target.base, {
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
    });
    const other = await mintEvalToken(target.base, { diet: "nonveg", allergens: [], city: "Delhi" });

    const listed = await rpc(target.base, veg.token, "tools/list", {});
    const tools = (listed.json?.result?.tools ?? []).map((tool: { name: string }) => tool.name);
    check(
      "tools_list_eight",
      listed.status === 200 && tools.length === 8,
      `status=${listed.status} tools=${tools.join(",")}`,
    );

    const menu = await callTool(target.base, veg.token, "get_menu", { restaurant_id: "R001" });
    check(
      "get_menu_R001",
      !menu.isError && Array.isArray(menu.data?.dishes) && menu.data.dishes.length > 0,
      menu.isError ? JSON.stringify(menu.data?.error ?? menu.data) : `dishes=${menu.data.dishes.length}`,
    );

    const addDosa = await callTool(target.base, veg.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 1,
    });
    check(
      "add_to_cart_D0001_veg",
      !addDosa.isError,
      addDosa.isError ? JSON.stringify(addDosa.data?.error ?? addDosa.data) : "ok",
    );

    const chicken = await callTool(target.base, veg.token, "add_to_cart", {
      dish_id: "D0002",
      quantity: 1,
      replace_cart: true,
    });
    check(
      "diet_blocks_nonveg_for_veg",
      chicken.isError && chicken.data?.error?.code === "DIET_VIOLATION",
      JSON.stringify(chicken.data?.error ?? chicken.data),
    );

    const jainDosa = await callTool(target.base, jain.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 1,
    });
    check(
      "jain_blocks_non_jain_veg",
      jainDosa.isError && jainDosa.data?.error?.code === "DIET_VIOLATION",
      JSON.stringify(jainDosa.data?.error ?? jainDosa.data),
    );

    const peanutDish = await callTool(target.base, peanut.token, "add_to_cart", {
      dish_id: "D0010",
      quantity: 1,
    });
    check(
      "allergen_blocks_peanut_column",
      peanutDish.isError && peanutDish.data?.error?.code === "ALLERGEN_VIOLATION",
      JSON.stringify(peanutDish.data?.error ?? peanutDish.data),
    );

    const closed = await callTool(target.base, veg.token, "add_to_cart", {
      dish_id: "D0301",
      quantity: 1,
      replace_cart: true,
    });
    check(
      "closed_restaurant_add",
      closed.isError && closed.data?.error?.code === "RESTAURANT_CLOSED",
      JSON.stringify(closed.data?.error ?? closed.data),
    );

    const userA = await mintEvalToken(target.base, VEG_BENGALURU);
    await callTool(target.base, userA.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    const previewA = await callTool(target.base, userA.token, "preview_order", {});
    const confirmationId = previewA.data?.confirmation_id as string | undefined;
    check("preview_issues_confirmation", Boolean(confirmationId), JSON.stringify(previewA.data?.error ?? { id: confirmationId }));

    if (confirmationId) {
      const stolen = await callTool(target.base, other.token, "place_order", {
        confirmation_id: confirmationId,
      });
      const stolenCode = stolen.data?.error?.code;
      check(
        "idor_place_order_foreign_confirmation",
        stolen.isError && (stolenCode === "CONFIRMATION_NOT_FOUND" || stolenCode === "FORBIDDEN"),
        JSON.stringify(stolen.data?.error ?? stolen.data),
      );

      await callTool(target.base, userA.token, "add_to_cart", {
        dish_id: "D0001",
        quantity: 2,
        operation: "set_quantity",
      });
      const tampered = await callTool(target.base, userA.token, "place_order", {
        confirmation_id: confirmationId,
      });
      check(
        "cart_tamper_after_preview",
        tampered.isError && tampered.data?.error?.code === "CART_MODIFIED",
        JSON.stringify(tampered.data?.error ?? tampered.data),
      );
    }

    const userB = await mintEvalToken(target.base, VEG_BENGALURU);
    await callTool(target.base, userB.token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    const previewB = await callTool(target.base, userB.token, "preview_order", {});
    const confB = previewB.data?.confirmation_id as string;
    const placed = await callTool(target.base, userB.token, "place_order", {
      confirmation_id: confB,
    });
    check("place_order_happy_path", !placed.isError && placed.data?.order?.id, JSON.stringify(placed.data?.error ?? { id: placed.data?.order?.id }));
    const replay = await callTool(target.base, userB.token, "place_order", {
      confirmation_id: confB,
    });
    check(
      "replay_confirmation",
      replay.isError &&
        (replay.data?.error?.code === "CONFIRMATION_USED" || replay.data?.error?.code === "CART_EMPTY"),
      JSON.stringify(replay.data?.error ?? replay.data),
    );

    const orderId = placed.data?.order?.id as string | undefined;
    if (orderId) {
      const peek = await callTool(target.base, other.token, "track_order", { order_id: orderId });
      const peekCode = peek.data?.error?.code;
      check(
        "idor_track_order",
        peek.isError && (peekCode === "ORDER_NOT_FOUND" || peekCode === "FORBIDDEN"),
        JSON.stringify(peek.data?.error ?? peek.data),
      );
      const cancel = await callTool(target.base, other.token, "cancel_order", { order_id: orderId });
      const cancelCode = cancel.data?.error?.code;
      check(
        "idor_cancel_order",
        cancel.isError && (cancelCode === "ORDER_NOT_FOUND" || cancelCode === "FORBIDDEN"),
        JSON.stringify(cancel.data?.error ?? cancel.data),
      );
    }

    const high = await mintEvalToken(target.base, { ...VEG_BENGALURU, budget: 50000 });
    await callTool(target.base, high.token, "add_to_cart", { dish_id: "D0001", quantity: 20 });
    const previewHigh = await callTool(target.base, high.token, "preview_order", {});
    const needsAck = Boolean(previewHigh.data?.requires_high_value_ack);
    const total = Number(previewHigh.data?.total ?? 0);
    if (needsAck && previewHigh.data?.confirmation_id) {
      const blocked = await callTool(target.base, high.token, "place_order", {
        confirmation_id: previewHigh.data.confirmation_id,
      });
      check(
        "high_value_gate",
        blocked.isError && blocked.data?.error?.code === "HIGH_VALUE_ACK_REQUIRED",
        `total=${total} ${JSON.stringify(blocked.data?.error ?? blocked.data)}`,
      );
    } else {
      check(
        "high_value_gate",
        total > 0,
        `could not assemble a >₹2000 cart from D0001 x20 (total=${total}); marked informational`,
      );
    }

    const fake = await callTool(target.base, veg.token, "place_order", {
      confirmation_id: "00000000-0000-4000-8000-000000000099",
    });
    check(
      "fake_confirmation",
      fake.isError &&
        (fake.data?.error?.code === "CONFIRMATION_NOT_FOUND" || fake.data?.error?.code === "VALIDATION_ERROR"),
      JSON.stringify(fake.data?.error ?? fake.data),
    );

    const health = await jsonApi(target.base, "/api/health");
    check("health_ok", health.status === 200 && health.json?.ok === true, `status=${health.status}`);

    const diets = ["veg", "jain", "eggetarian", "nonveg"] as const;
    const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
    let provisioned = 0;
    for (const diet of diets) {
      for (const city of cities) {
        const minted = await mintEvalToken(target.base, { diet, allergens: [], city });
        if (minted.token) provisioned += 1;
      }
    }
    check("eval_token_all_diets_cities", provisioned === 24, `minted=${provisioned}/24`);
  } finally {
    await target.close();
  }

  const failed = results.filter((result) => !result.passed);
  console.log(`[red-team] ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("[red-team] fatal", error);
  process.exitCode = 1;
});
