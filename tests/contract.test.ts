import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { MCP_TOOL_NAMES } from "../packages/contracts/src/index.js";
import { startTestServer } from "./helpers.js";

const fixturePath = path.resolve(process.cwd(), "evals", "fixtures", "tools-list.json");

function rawRequest(
  base: string,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: options.path,
        method: options.method,
        headers: options.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test("stateless MCP auth, tool list fixture and transport methods", async (t) => {
  const server = await startTestServer({ seed: false });
  t.after(() => server.close());
  const { token } = await server.evalToken({ diet: "veg", allergens: [], city: "Bengaluru" });
  assert.match(token, /^tg_/);

  // Missing, malformed and unknown bearer tokens are 401 JSON-RPC with a challenge.
  for (const header of [undefined, "Bearer", "Bearer not-a-token", "Bearer tg_does_not_exist_but_is_long_enough"]) {
    const response = await rawRequest(server.base, {
      method: "POST",
      path: "/mcp",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(header ? { Authorization: header } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(response.status, 401, `bearer ${header}`);
    const json = JSON.parse(response.body);
    assert.equal(json.jsonrpc, "2.0");
    assert.ok(json.error);
    assert.match(String(response.headers["www-authenticate"]), /Bearer/);
  }

  // No initialize handshake is required: stateless POST tools/list works directly.
  const listed = await server.rpc(token, "tools/list", {}, 3);
  assert.equal(listed.status, 200);
  const tools = listed.json.result.tools as Array<Record<string, unknown>>;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...MCP_TOOL_NAMES],
  );
  for (const tool of tools) {
    assert.equal(typeof tool.description, "string");
    assert.equal(typeof tool.inputSchema, "object");
  }

  // The checked-in fixture freezes the whole tools/list payload.
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as { tools: Array<Record<string, unknown>> };
  assert.deepEqual(tools, fixture.tools);

  // A narrower Accept header is normalised, not rejected.
  const narrow = await rawRequest(server.base, {
    method: "POST",
    path: "/mcp",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
  });
  assert.equal(narrow.status, 200);
  assert.equal(JSON.parse(narrow.body).result.tools.length, 8);

  // GET and DELETE are transport-dependent; this server advertises POST only.
  for (const method of ["GET", "DELETE"]) {
    const response = await rawRequest(server.base, {
      method,
      path: "/mcp",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" },
    });
    assert.equal(response.status, 405);
    assert.match(String(response.headers.allow), /POST/);
    assert.equal(JSON.parse(response.body).jsonrpc, "2.0");
  }

  // Host and Origin allowlists protect the MCP surface.
  const badHost = await rawRequest(server.base, {
    method: "POST",
    path: "/mcp",
    headers: {
      Host: "evil.example.com",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
  });
  assert.equal(badHost.status, 403);

  const badOrigin = await server.json("/mcp", {
    method: "POST",
    token,
    body: { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
    headers: { Accept: "application/json, text/event-stream", Origin: "https://evil.example.com" },
  });
  assert.equal(badOrigin.status, 403);

  const goodOrigin = await server.json("/mcp", {
    method: "POST",
    token,
    body: { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} },
    headers: { Accept: "application/json, text/event-stream", Origin: "http://localhost:3000" },
  });
  assert.equal(goodOrigin.status, 200);
  assert.equal(goodOrigin.headers.get("access-control-allow-origin"), "http://localhost:3000");

  const preflight = await fetch(`${server.base}/api/eval/token`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://localhost:3000",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:3000");
});

test("eval tokens isolate all four diets across all six cities", async (t) => {
  const server = await startTestServer({ seed: false });
  t.after(() => server.close());

  const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
  const diets = ["veg", "jain", "eggetarian", "nonveg"] as const;
  const tokens = new Set<string>();
  const userIds = new Set<string>();

  for (const city of cities) {
    for (const diet of diets) {
      const issued = await server.evalToken({
        diet,
        allergens: diet === "veg" ? ["peanut"] : [],
        city,
        budget: 450,
      });
      assert.equal(issued.status, 200, `${diet}/${city}`);
      assert.equal(issued.json.ok, true);
      assert.match(issued.token, /^tg_/);
      assert.equal(issued.json.profile.diet, diet);
      assert.equal(issued.json.profile.city, city);
      assert.equal(issued.json.profile.is_eval_user, true);
      assert.equal(issued.json.profile.budget, 450);
      assert.equal(issued.json.profile.address.version, 1);
      assert.ok(issued.json.user_id);
      assert.ok(issued.json.expires_at);
      tokens.add(issued.token);
      userIds.add(issued.json.user_id);

      const profile = await server.json("/api/profile", { token: issued.token });
      assert.equal(profile.status, 200);
      assert.equal(profile.json.profile.id, issued.json.user_id);
      assert.equal(profile.json.profile.diet, diet);
      assert.equal(profile.json.profile.city, city);
      if (diet === "veg") assert.deepEqual(profile.json.profile.allergens, ["peanut"]);
    }
  }
  assert.equal(tokens.size, 24);
  assert.equal(userIds.size, 24);

  const invalid = await server.evalToken({ diet: "vegan", allergens: [], city: "Bengaluru" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, "VALIDATION_ERROR");
});

test("signup, login and profile versioning", async (t) => {
  const server = await startTestServer({ seed: false });
  t.after(() => server.close());

  const signup = await server.json("/api/auth/signup", {
    method: "POST",
    body: {
      email: "Person@Example.com",
      password: "correct horse battery",
      city: "Mumbai",
      diet: "veg",
      allergens: ["groundnut"],
      budget: 500,
    },
  });
  assert.equal(signup.status, 200);
  assert.equal(signup.json.ok, true);
  assert.match(signup.json.token, /^tg_/);
  assert.equal(signup.json.profile.email, "person@example.com");
  assert.deepEqual(signup.json.profile.allergens, ["peanut"]);

  const duplicate = await server.json("/api/auth/signup", {
    method: "POST",
    body: {
      email: "person@example.com",
      password: "another password",
      city: "Mumbai",
      diet: "veg",
      allergens: [],
    },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.error.code, "VALIDATION_ERROR");

  const wrongPassword = await server.json("/api/auth/login", {
    method: "POST",
    body: { email: "person@example.com", password: "wrong password" },
  });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.json.error.code, "INVALID_TOKEN");

  const login = await server.json("/api/auth/login", {
    method: "POST",
    body: { email: "person@example.com", password: "correct horse battery" },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.profile.id, signup.json.profile.id);
  assert.notEqual(login.json.token, signup.json.token);
  // The previous token is rotated out.
  const oldToken = await server.json("/api/profile", { token: signup.json.token });
  assert.equal(oldToken.status, 401);

  const patch = await server.json("/api/profile", {
    method: "PATCH",
    token: login.json.token,
    body: { diet: "jain", allergens: ["dairy"], budget: null },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.profile.diet, "jain");
  assert.deepEqual(patch.json.profile.allergens, ["dairy"]);
  assert.equal(patch.json.profile.budget, null);
  assert.equal(patch.json.profile.profile_version, 2);
  assert.equal(patch.json.profile.address.version, 1);

  const moved = await server.json("/api/profile", {
    method: "PATCH",
    token: login.json.token,
    body: { city: "Pune", address_lat: 18.53, address_lng: 73.85, address_label: "Home" },
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.profile.city, "Pune");
  assert.equal(moved.json.profile.address.label, "Home");
  assert.equal(moved.json.profile.address.version, 2);
  assert.equal(moved.json.profile.profile_version, 2);

  const noChange = await server.json("/api/profile", {
    method: "PATCH",
    token: login.json.token,
    body: { city: "Pune" },
  });
  assert.equal(noChange.status, 200);
  assert.equal(noChange.json.profile.address.version, 2);
  assert.equal(noChange.json.profile.profile_version, 2);

  const unknownField = await server.json("/api/profile", {
    method: "PATCH",
    token: login.json.token,
    body: { admin: true },
  });
  assert.equal(unknownField.status, 400);
});

test("rate limits return 429 RATE_LIMITED", async (t) => {
  const server = await startTestServer({
    seed: false,
    env: { RATE_EVAL_TOKEN_MAX: "2", RATE_WINDOW_MS: "60000" },
  });
  t.after(() => server.close());

  const body = { diet: "veg", allergens: [], city: "Delhi" };
  assert.equal((await server.evalToken(body)).status, 200);
  assert.equal((await server.evalToken(body)).status, 200);
  const limited = await server.evalToken(body);
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, "RATE_LIMITED");
});
