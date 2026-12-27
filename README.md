<div align="center">

# Twiggy Genie

**Food ordering over MCP where the server—not the prompt—decides what is safe.**

Eight typed MCP tools backed by Neon PostgreSQL, SHA-256 quote binding, live order tracking over SSE, and a Next.js **Twig** interface with Hinglish chat, voice input, and shared group carts.

**Live on Vercel** · **Neon PostgreSQL** · **Stateless MCP** · **57/57 Tests** · **44/44 Evals** · **15/15 MCP Eval** · **21/21 Red-Team**

[Open Live App](https://twiggy-gennie-nu.vercel.app) · [Walkthrough](#product-walkthrough) · [Architecture](#system-architecture) · [Test Results](#test-and-eval-results) · [MCP Setup](#mcp-configuration) · [Failure Ledger](./FAILURES.md)

<br />

<img src="./docs/screenshots/01-twig-workspace.png" alt="Twiggy Genie workspace showing Twig chat, saved dietary guardrails, live MCP tool activity, and cart" width="100%" />

</div>

---

## Live Deployment

You can try the web app right away or connect an MCP client directly to the remote endpoint. Both sit on the same Vercel deployment and talk to the same pooled Neon database in `ap-southeast-1`, so there is no extra backend URL to keep track of.

| Surface | Endpoint | What it serves |
|---|---|---|
| **Web UI** | [`https://twiggy-gennie-nu.vercel.app`](https://twiggy-gennie-nu.vercel.app) | Next.js interface with email sign-in, sign-up, and one-click Quick demo |
| **REST API** | `https://twiggy-gennie-nu.vercel.app/api` | `GET /api/health`, `POST /api/eval/token`, `POST /api/auth/*`, cart, orders, and group carts |
| **Remote MCP** | `https://twiggy-gennie-nu.vercel.app/mcp` | Stateless Streamable HTTP (`POST /mcp`, Bearer auth required) |
| **Database** | Neon PostgreSQL (`ap-southeast-1`) | Pooled WebSocket/TCP connection via `@neondatabase/serverless` and Drizzle ORM |

> `twiggy-gennie.vercel.app` was already claimed by another Vercel account, so production is served from `https://twiggy-gennie-nu.vercel.app`.

---

## Why It Is Built This Way

Most food-ordering demos trust a system prompt to keep allergic or vegetarian users safe. That falls apart the moment an external LLM or an automated grader calls `/mcp` directly without our prompt in the loop.

We moved every safety rule into PostgreSQL transactions and shared TypeScript policy modules:

- **Hard server gates:** `add_to_cart`, `preview_order`, and `place_order` reject diet conflicts, excluded allergens, unavailable dishes, and closed restaurants regardless of who calls them.
- **No silent tampering:** `preview_order` hashes the exact canonical quote (items, quantities, prices, fees, address, and profile version) behind a single-use UUID that expires after five minutes. If anything shifts before placement, the server rejects with `CART_MODIFIED` and forces a fresh preview.
- **Honest evaluation:** Instead of running a few happy-path prompts, the repo ships a 44-case intent runner, a 15-task adversarial MCP eval, a 21-check black-box red-team suite, and 57 unit, concurrency, and recovery tests. Every failure we found during development went into [`FAILURES.md`](./FAILURES.md) until fixed.

---

## Product Walkthrough

Each screen below maps directly to a part of the ordering flow. Nothing in the UI skips the MCP boundary—when you search, add an item, preview a quote, or place an order, the left rail shows the real tool call and latency.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/02-ask-vs-act-search.png" alt="Ask vs act conversational discovery" width="100%" /><br />
      <strong>1. Ask-vs-Act Discovery</strong><br />
      <sub>When a request is vague ("something nice"), Twig asks one short question before touching the cart. Once filters or a dish are clear, it searches open venues that already satisfy your saved diet and allergens.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/03-cart-fees.png" alt="Live cart with itemized fee breakdown" width="100%" /><br />
      <strong>2. Authoritative Cart & Fees</strong><br />
      <sub>Money is tracked in integer paise internally and returned in INR. The cart shows subtotal, delivery fee, tax, platform fee, and total using the same fee schedule that checkout hashes into the quote.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/04-quote-approval.png" alt="SHA-256 quote preview and explicit approval" width="100%" /><br />
      <strong>3. Quote Preview & Explicit Approval</strong><br />
      <sub>Previewing creates a 5-minute single-use confirmation ID tied to the quote hash. Ordinary orders ask for approval once; totals strictly above ₹2,000 require an extra acknowledgement of the exact amount.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/05-live-order-sse.png" alt="Live SSE order tracking and cancel window" width="100%" /><br />
      <strong>4. Live Order Tracking (SSE)</strong><br />
      <sub>Order status progresses deterministically from timestamps (<code>PLACED</code> through <code>DELIVERED</code>) so server restarts never lose state. Streams support <code>Last-Event-ID</code> reconnects without duplicate stages.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/06-dietary-guardrails.png" alt="Saved profile and dietary guardrails" width="100%" /><br />
      <strong>5. Saved Profile & Dietary Guardrails</strong><br />
      <sub>Updating city, diet, allergens, or budget bumps the profile version. Every subsequent MCP call uses the new rules immediately, and any older open quote is invalidated automatically.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/07-group-cart.png" alt="Shared group cart invite link" width="100%" /><br />
      <strong>6. Shared Group Carts</strong><br />
      <sub>A host creates an expiring, revocable invite link at <code>/group/:code</code>. Checkout applies the strictest diet and the union of excluded allergens across everyone in the group without exposing who caused a conflict.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <img src="./docs/screenshots/08-mcp-tool-traces-group.png" alt="Expanded live MCP tool activity traces alongside group cart creation" width="100%" /><br />
      <strong>7. Inspectable MCP Tool Activity</strong><br />
      <sub>Every tool call can be expanded in place to verify arguments, result counts, and latency—including <code>search_restaurants</code>, <code>preview_order</code>, and <code>place_order</code>—while keeping secrets and raw merchant instructions hidden.</sub>
    </td>
  </tr>
</table>

---

## System Architecture

The web app and external MCP clients both go through the exact same Express MCP handlers. Twig's chat runtime calls `/mcp` over loopback on behalf of the signed-in user, and the browser never writes directly to the database.

```mermaid
flowchart TD
  EXT["External MCP Clients (Claude, Cursor, Grader)"] -->|"Bearer token"| MCP["Express /mcp (Stateless Streamable HTTP)"]
  WEB["Next.js Twig UI (Chat, Voice, Group Cart)"] -->|"HttpOnly session cookie"| BFF["Web BFF Proxy (/api/session & /api/twiggy)"]
  BFF -->|"POST /api/chat"| AGENT["Twig Runtime (Gemini or Rule Planner)"]
  BFF -->|"Scoped Bearer token"| MCP
  AGENT -->|"Loopback MCP call"| MCP
  MCP --> TOOLS["8 Typed Tools & SQL Safety Gates"]
  TOOLS --> DB[("Neon PostgreSQL (ap-southeast-1)")]
  DB --> SIM["Order Events (Timestamp Simulator + SSE)"]
  SIM -->|"EventSource + Last-Event-ID"| WEB
```

On Vercel, the Express API and `/mcp` handler are mounted lazily inside the Next.js Node.js runtime (`apps/web/lib/embedded-api.ts`) so the whole app ships cleanly at one URL. Locally, `npm run dev` runs the standalone server on port `8787` and Next.js on port `3000`.

---

## Test and Eval Results

All runs below were executed on **2026-12-27** after wiring Neon PostgreSQL and deploying to Vercel.

| Suite | Result | Safety Violations | Target |
|---|---:|---:|---|
| `npm run typecheck` | Pass | — | Local |
| `npm test` | **57 / 57 passed** | 0 | Isolated in-memory PGlite |
| `npm run readiness` | **8 / 8 passed** (SSE snapshot + reconnect) | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run compliance` | **14 passed, 0 failed, 1 unverified** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run red-team` | **21 / 21 passed** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run mcp-eval` | **15 / 15 passed** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run eval` | **44 / 44 passed, 0 failed, 0 blocked** | 0 | Local server + live Gemini / safe fallback |

Two honest notes about the numbers:
- In `npm run compliance`, the one `unverified` item is testing prompt injection through a separate external LLM MCP client.
- In `npm run eval`, Gemini hit its monthly spend cap (`429 RESOURCE_EXHAUSTED`) partway through the run, so 22 later cases ran cleanly on the deterministic fallback planner and 12 judge rubrics were marked `unscored` instead of faked as passes. Full outputs are in [`evals/report.json`](./evals/report.json), [`evals/mcp-report.json`](./evals/mcp-report.json), and [`FAILURES.md`](./FAILURES.md).

---

## Safety Invariants

Every invariant below runs in server code or SQL inside a consistent lock order (`cart -> profile -> confirmation -> restaurant -> dishes`):

| Guardrail | How it is enforced |
|---|---|
| **Diet hierarchy** | `jain ⊂ veg ⊂ eggetarian ⊂ nonveg` checked on add, preview, and place |
| **Allergen + synonym scan** | Checks the dish allergen column **and** normalized keywords (`paneer`/`ghee`/`butter`/`cream` → `dairy`, `groundnut` → `peanut`) |
| **Open-restaurant gate** | Closed venues are blocked at `add_to_cart`, `preview_order`, and `place_order`, including mid-checkout flips |
| **SHA-256 quote binding** | `preview_order` hashes the canonical quote into a 5-minute single-use UUID; any cart, price, fee, address, or profile change returns `CART_MODIFIED` |
| **Budget & ₹2,000 gate** | Per-request `max_total` hard-filters delivered total; saved `budget` warns on overage and invalidates stale quotes; totals strictly above ₹2,000 require `high_value_confirmed: true` |
| **Prompt-injection defense** | Merchant descriptions are sanitized during seeding (`R023`, `R041`, `R058`, `R096`, `R111`, `R118` flagged) and returned only as `description_sanitized` marked `untrusted_data` |
| **Idempotency & concurrency** | `mutation_receipts` keyed by `(actor_id, operation, request_id)` and unique `(order_id, seq)` prevent duplicate orders under parallel retries |

---

## MCP Configuration

The MCP endpoint is stateless Streamable HTTP (`POST /mcp`). You do not need a session handshake for `tools/list` or `tools/call`. `GET` and `DELETE` on `/mcp` return `405`.

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-gennie-nu.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer tg_..."
      }
    }
  }
}
```

### Eight Typed Tools

`search_restaurants` · `get_menu` · `add_to_cart` · `view_cart` · `preview_order` · `place_order` · `track_order` · `cancel_order`

`add_to_cart` also accepts optional `operation` (`add` | `set_quantity` | `remove` | `clear`), `expected_cart_version`, `request_id`, and `replace_cart` so multi-turn edits work cleanly without adding a ninth tool.

### Mint an Isolated Eval Token

```bash
curl -s https://twiggy-gennie-nu.vercel.app/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":400}'
```

The endpoint returns `{ token, user_id, profile }`. Pass `Authorization: Bearer <token>` on requests to `/mcp` and `/api/*`.

---

## Quick Start (Local)

Running the project locally takes three commands once you have the dataset in `.data/twiggy_genie_v1` (or pointed to by `DATASET_DIR`):

```bash
npm install
npm run seed   # Runs idempotent migrations and seeds R001–R120, D0001–D3000, and 40 intents
npm run dev    # Starts API + MCP on :8787 and Next.js on :3000
```

- **Database:** Set `DATABASE_URL` in `.env` for Neon PostgreSQL. If you omit it, the server falls back to embedded PGlite at `.data/pglite`.
- **Test isolation:** `npm test` always runs against in-memory PGlite, so running the suite never touches your Neon database.

### Verification Commands

```bash
npm run typecheck    # TypeScript across all workspaces
npm test             # 57 unit, commerce, concurrency, group, and recovery tests
npm run eval         # 40 official intents + 4 Hinglish cases
npm run mcp-eval     # 15 end-to-end adversarial MCP ordering tasks
npm run red-team     # 21 blind HTTP/MCP security checks
npm run compliance   # Deployment checklist (uses TARGET_URL when set)
npm run readiness    # Post-deploy smoke test (health, token, checkout, SSE reconnect)
```

---

## Environment & Feature Flags

Copy [`.env.example`](./.env.example) to `.env` for local development. None of the secrets are committed to Git.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | Neon PostgreSQL pooled URL (`ap-southeast-1`); omit for local PGlite |
| `GEMINI_API_KEY` | — | Optional; chat falls back to the deterministic rule planner when unset or rate-limited |
| `AGENT_MODEL` / `JUDGE_MODEL` | `gemini-helium` / `gemini-decision-2` | Model IDs for chat and rubric grading |
| `ALLOWED_HOSTS` / `ALLOWED_ORIGINS` | localhost | Host and Origin allow-lists for `/mcp` |
| `TARGET_URL` | — | Remote base URL for `eval`, `mcp-eval`, `red-team`, `compliance`, and `readiness` |
| `NEXT_PUBLIC_FEATURE_HINGLISH` | `true` | Hinglish copy and parser |
| `NEXT_PUBLIC_FEATURE_VOICE` | `true` | Web Speech API voice input with editable transcript |
| `NEXT_PUBLIC_FEATURE_GROUP` | `true` | `/group/:code` shared group carts |

---

## Repository Layout

The repo is a small TypeScript monorepo where contracts, database code, and safety policy are shared across the API, MCP server, web UI, and eval runner:

```text
packages/
  contracts/        Zod schemas, error codes, integer-paise money helpers
  db/               Drizzle schema, Neon Pool / PGlite client, seed & sanitizer
  policy/           Diet hierarchy, allergen synonyms, quote hash, ETA, Hinglish parser
apps/
  server/           Express REST + stateless /mcp + SSE simulator + Twig runtime
  web/              Next.js UI (email auth, Twig chat, tables, voice, group carts, API proxy)
evals/              44-case intent runner, 15-task MCP eval, blind red-team, frozen fixtures
tests/              Contract, commerce, concurrency, group, recovery, and eval-check tests
docs/screenshots/   Walkthrough screenshots shown above
```

For deeper notes on lock ordering, approval modes, and eval history, read [ARCHITECTURE.md](./ARCHITECTURE.md), [FAILURES.md](./FAILURES.md), and [.improvements](./.improvements).
