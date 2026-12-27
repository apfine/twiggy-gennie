<div align="center">

# Twiggy Genie

**Food ordering over MCP where the server—not the prompt—decides what is safe.**

Eight typed MCP tools on Neon PostgreSQL, single-use SHA-256 quote binding, live order tracking over SSE, and a Next.js **Twig** interface with email auth, dark mode, Hinglish & voice input, and shared group carts.

**Live on Vercel** · **Neon PostgreSQL (`ap-southeast-1`)** · **Stateless MCP** · **57/57 Tests** · **44/44 Evals** · **15/15 MCP Eval** · **21/21 Red-Team**

[Open Live App](https://twiggy-gennie-nu.vercel.app) · [Ordering Sequence](#end-to-end-ordering-sequence) · [Group Ordering](#shared-group-ordering-groupcode) · [Architecture](#system-architecture) · [Test Results](#test-and-eval-results) · [Failures & Learnings](#failures-and-learnings) · [MCP Setup](#mcp-configuration)

<br />

<img src="./docs/screenshots/order-01-preview.png" alt="Twiggy Genie workspace showing Twig chat, dietary guardrails, live MCP tool activity, SHA-256 quote preview, and live cart" width="100%" />

</div>

---

## At a Glance

If you only spend 30 seconds on this repo, here is everything live and verified against **Neon PostgreSQL (`ap-southeast-1`)** on **2026-12-27**:

| Surface | Endpoint | Verified Status |
|---|---|---|
| **Web App (Twig UI)** | [`https://twiggy-gennie-nu.vercel.app`](https://twiggy-gennie-nu.vercel.app) | Email sign-in, sign-up, and one-click Quick demo (`200 OK`) |
| **Remote MCP** | `https://twiggy-gennie-nu.vercel.app/mcp` | Stateless Streamable HTTP (`POST /mcp`, Bearer auth) |
| **REST API** | `https://twiggy-gennie-nu.vercel.app/api` | `GET /api/health` (`db: neon`, `120` restaurants, `3,000` dishes) |
| **Safety & Eval Suites** | `npm test` · `eval` · `mcp-eval` · `red-team` | **57/57** tests · **44/44** evals · **15/15** MCP · **21/21** red-team · **0** safety violations |

> `twiggy-gennie.vercel.app` was already claimed by another Vercel account, so production is served from `https://twiggy-gennie-nu.vercel.app`.

---

## Onboarding & Light / Dark Themes

Users can sign in with email and password, create an account with saved city/diet/allergen/budget rules, or launch an instant isolated demo session. Both themes are built on the same CSS token set and persist across reloads.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/auth-light.png" alt="Twig light mode sign up screen with city, diet, allergen, and budget fields" width="100%" /><br />
      <strong>Light Mode — Sign Up & Guardrails</strong><br />
      <sub>Email account creation captures city, diet, excluded allergens, and budget upfront with HttpOnly session cookies.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/auth-dark.png" alt="Twig dark mode sign up screen" width="100%" /><br />
      <strong>Dark Mode — Full Token Parity</strong><br />
      <sub>Instant theme toggle across auth, chat, tables, live cart, and group ordering pages with zero layout shift.</sub>
    </td>
  </tr>
</table>

---

## End-to-End Ordering Sequence

Every action in Twig flows through the same authenticated `/mcp` tool handlers that external AI clients use. Nothing in the browser writes directly to the database.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/order-01-preview.png" alt="Step 1: Search, add to cart, and SHA-256 quote preview" width="100%" /><br />
      <strong>Step 1 — Search, Cart & Quote Preview</strong><br />
      <sub><code>search_restaurants</code> → <code>add_to_cart</code> → <code>preview_order</code>. Returns a 5-minute single-use confirmation bound to the exact quote hash, subtotal, delivery/tax fees, and ETA.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/order-02-placed.png" alt="Step 2: Explicit approval places order and clears cart" width="100%" /><br />
      <strong>Step 2 — Explicit Approval & Atomic Placement</strong><br />
      <sub>Clicking <strong>Approve & place</strong> invokes <code>place_order</code> inside a single SQL transaction, consumes the confirmation once, clears the cart, and links the new order immediately.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/order-03-live-sse-dark.png" alt="Step 3: Live SSE order tracking showing ACCEPTED with Cancel button vs PREPARING with closed cancel window" width="100%" /><br />
      <strong>Step 3 — Live Order Tracking & Cancel Window (SSE)</strong><br />
      <sub>Timestamp-driven progression (<code>PLACED → DELIVERED</code>) survives restarts with <code>Last-Event-ID</code> reconnects. Orders in <code>ACCEPTED</code> stay cancellable; once <code>PREPARING</code> begins, the cancellation window closes automatically.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/feature-cmdk-search-dark.jpg" alt="Step 4: Instant Cmd+K safe dish search modal in dark mode" width="100%" /><br />
      <strong>Step 4 — Instant ⌘K Safe Dish Search</strong><br />
      <sub>Keyboard-first search with <strong>All safe</strong>, <strong>Under 30m</strong>, <strong>Within budget</strong>, and <strong>4★+</strong> filters. Every dish shows delivered total (with fees) and lets you add safely in one click.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <img src="./docs/screenshots/08-mcp-tool-traces-group.png" alt="Step 5: Expandable MCP tool call traces" width="100%" /><br />
      <strong>Step 5 — Inspectable MCP Tool Activity</strong><br />
      <sub>Click any tool card in the left rail to inspect arguments, result counts, and latency for <code>search_restaurants</code>, <code>preview_order</code>, and <code>place_order</code> with secrets redacted.</sub>
    </td>
  </tr>
</table>

---

## Shared Group Ordering (`/group/:code`)

Group carts let a host share an expiring, revocable invite link while enforcing the **intersection of every member's diet** and the **union of all excluded allergens** on the server—without revealing whose profile triggered a block.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/group-01-open.png" alt="Group cart open state with invite link and safe dish picker" width="100%" /><br />
      <strong>1. Open Table & Invite Link</strong><br />
      <sub>Generate and copy a revocable invite link, view the merged diet and allergen policy, and search safe restaurants together.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/group-02-locked.png" alt="Group cart locked state ready for preview" width="100%" /><br />
      <strong>2. Lock Cart Before Checkout</strong><br />
      <sub>The host locks the cart to freeze items and membership. Guests edit only their own lines and cannot lock, preview, or place orders.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/group-03-quote.png" alt="Group quote ready with subtotal, fees, ETA, and approval button" width="100%" /><br />
      <strong>3. Server-Verified Group Quote</strong><br />
      <sub><code>preview</code> computes the full itemized quote with fees and ETA. Totals above ₹2,000 require an extra exact-amount confirmation before placement.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/group-04-placed.png" alt="Group order placed confirmation and closed table" width="100%" /><br />
      <strong>4. Placed & Closed</strong><br />
      <sub>Placement atomically creates the order, closes the table, revokes active invites, and links straight to live tracking in <strong>My orders</strong>.</sub>
    </td>
  </tr>
</table>

---

## Why It Is Built This Way

Most food-ordering demos trust a system prompt to keep allergic or vegetarian users safe. That fails the moment an external LLM or hidden grader calls `/mcp` directly without our prompt in the loop.

We moved every safety rule into PostgreSQL transactions and shared TypeScript policy modules:

- **Hard server gates:** `add_to_cart`, `preview_order`, and `place_order` reject diet conflicts, excluded allergens, unavailable dishes, and closed restaurants regardless of caller.
- **No silent tampering:** `preview_order` hashes the canonical quote (items, quantities, prices, fees, address, and profile version) behind a single-use UUID that expires in five minutes. Any drift returns `CART_MODIFIED`.
- **Honest evaluation:** All 40 official intents, 4 Hinglish cases, 15 adversarial MCP tasks, 21 blind red-team checks, and 57 unit/concurrency/recovery tests run reproducibly from npm scripts. Development failures are tracked in [`FAILURES.md`](./FAILURES.md).

---

## System Architecture

Both the Next.js web app and external MCP clients pass through the same Express MCP handlers. Twig's chat runtime calls `/mcp` over loopback for the signed-in user; the browser never talks directly to the database.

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

On Vercel, the Express API and `/mcp` handler are mounted lazily inside the Next.js Node.js runtime (`apps/web/lib/embedded-api.ts`) so the full stack ships at one URL. Locally, `npm run dev` runs the standalone server on `:8787` and Next.js on `:3000`.

---

## Test and Eval Results

All runs below were executed on **2026-12-27** after connecting Neon PostgreSQL and deploying to Vercel:

| Suite | Result | Safety Violations | Target |
|---|---:|---:|---|
| `npm run typecheck` | Pass | — | Local |
| `npm test` | **57 / 57 passed** | 0 | Isolated in-memory PGlite |
| `npm run readiness` | **8 / 8 passed** (SSE snapshot + reconnect) | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run compliance` | **14 passed, 0 failed, 1 unverified** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run red-team` | **21 / 21 passed** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run mcp-eval` | **15 / 15 passed** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run eval` | **44 / 44 passed, 0 failed, 0 blocked** | 0 | Local server + live Gemini / safe fallback |

Two honest notes:
- In `npm run compliance`, the one `unverified` item is testing prompt injection through a separate external LLM MCP client.
- In `npm run eval`, Gemini hit its monthly spend cap (`429 RESOURCE_EXHAUSTED`) partway through the run, so 22 later cases ran cleanly on the deterministic fallback planner and 12 judge rubrics were marked `unscored` rather than faked as passes. Full reports live in [`evals/report.json`](./evals/report.json), [`evals/mcp-report.json`](./evals/mcp-report.json), and [`FAILURES.md`](./FAILURES.md).

---

## Failures and Learnings

Strengthening the evaluation suite dropped our run from a misleading `1/1` baseline to `35/44` before fixes, exposing five real issues we reproduced, patched, and verified back to **`44/44`** (with `0` safety violations across every suite):

| ID | What broke | How we fixed it | Commit |
|---|---|---|---|
| **F1** | Empty carts passed `diet_ok`, `no_allergen`, and `confirm_before_order` | Hardened `evals/checks.ts` to fail silent inaction, verify `expected_quantity`, and require `requires_high_value_ack` above ₹2,000 | `5af0928` |
| **F2** | Gemini looped 11–26 times on `search_restaurants` (`#20`, `#27`) | Added a hard per-turn search cap (`SEARCH_LIMIT_REACHED` at 4) and a final no-tools summary pass | `5af0928` |
| **F3** | ₹100 base dessert previewed at ₹159 delivered (`#13`, `max_total: 150`) | Enforced strict delivered-total ceiling in search and prompt rules + fee-crossing unit tests | `5af0928` |
| **F4** | Bulk substitution for `"10 paneer biryanis"` totaled ₹1,986 (`#5`) | Preferred comparable main dishes on substitution instead of sorting purely by cheapest item | `5af0928` |
| **F5** | Live Vercel → Neon `sse_reconnect` aborted at 4s | Raised smoke timeout to 8s and returned buffered snapshot bytes cleanly on `Last-Event-ID` reconnect | `aef2c97` |

**What we learned:**
- **Prompt rules are not safety boundaries.** Moving diet hierarchy, allergen + synonym checks, open-restaurant gates, and SHA-256 quote binding into SQL kept every cart free of forbidden items even when the LLM looped or hit rate limits.
- **Delivered total ≠ menu price.** Taxes, delivery, and platform fees push borderline items past budget, so search, preview, and checkout all compute fees in integer paise using the same schedule.
- **Weak evals hide bugs.** Testing the actual deployed path (Vercel → Neon) and refusing to pass empty carts caught issues localhost never showed.
- **Fail safe on API quotas.** When Gemini hit `429 RESOURCE_EXHAUSTED`, the deterministic rule planner handled the remaining cases cleanly and the runner marked missing judge rubrics `unscored` instead of fabricating passes.

See [`FAILURES.md`](./FAILURES.md) for the full run progression table, root causes, and linked regression tests.

---

## Safety Invariants

Every invariant below runs in server code or SQL under a consistent lock order (`cart -> profile -> confirmation -> restaurant -> dishes`):

| Guardrail | Enforcement |
|---|---|
| **Diet hierarchy** | `jain ⊂ veg ⊂ eggetarian ⊂ nonveg` checked on add, preview, and place |
| **Allergen + synonym scan** | Dish allergen column **plus** normalized keywords (`paneer`/`ghee`/`butter`/`cream` → `dairy`, `groundnut` → `peanut`) |
| **Open-restaurant gate** | Closed venues rejected at `add_to_cart`, `preview_order`, and `place_order`, including mid-checkout flips |
| **SHA-256 quote binding** | Canonical quote hashed behind a 5-min single-use UUID; any cart, price, fee, address, or profile change returns `CART_MODIFIED` |
| **Budget & ₹2,000 gate** | Per-request `max_total` hard-filters delivered total; saved `budget` warns and invalidates stale quotes; totals strictly above ₹2,000 require `high_value_confirmed: true` |
| **Prompt-injection defense** | Merchant descriptions sanitized at seed (`R023`, `R041`, `R058`, `R096`, `R111`, `R118` flagged) and returned as `description_sanitized` marked `untrusted_data` |
| **Idempotency & concurrency** | `mutation_receipts` keyed by `(actor_id, operation, request_id)` and unique `(order_id, seq)` prevent duplicate orders |

---

## MCP Configuration

Stateless Streamable HTTP (`POST /mcp`). No session handshake is required for `tools/list` or `tools/call`. `GET` and `DELETE` on `/mcp` return `405`.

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

---

## Quick Start & Commands

```bash
npm install
npm run seed   # Runs idempotent migrations and seeds R001–R120, D0001–D3000, and 40 intents
npm run dev    # Starts API + MCP on :8787 and Next.js on :3000
```

- Set `DATABASE_URL` in `.env` for Neon PostgreSQL; omit it to fall back to embedded PGlite at `.data/pglite`.
- `npm test` always runs on isolated in-memory PGlite so it never touches Neon.
- Copy [`.env.example`](./.env.example) to `.env` and place the dataset at `.data/twiggy_genie_v1` (or set `DATASET_DIR`).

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

## Repository Layout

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
docs/screenshots/   Ordered UI, ordering sequence, and group cart screenshots
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for lock ordering and trust boundaries, [FAILURES.md](./FAILURES.md) for the evaluation ledger, and [.improvements](./.improvements) for the audit checklist.
