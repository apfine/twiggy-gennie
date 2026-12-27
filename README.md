<div align="center">

# Twiggy Genie

**Safe, MCP-native food ordering for any AI assistant.**

Eight typed MCP tools, SQL-enforced diet / allergen / open-restaurant gates, single-use SHA-256 quote confirmations, and a modern Next.js **Twig** interface with live MCP tool activity, SSE order tracking, Hinglish & voice ordering, and shared group carts.

<p>
  <a href="https://twiggy-gennie-nu.vercel.app"><img src="https://img.shields.io/badge/Live-Vercel-000000?style=flat-square&logo=vercel" alt="Live on Vercel" /></a>
  <img src="https://img.shields.io/badge/Database-Neon%20PostgreSQL-00E599?style=flat-square&logo=postgresql&logoColor=000" alt="Neon PostgreSQL" />
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-2563EB?style=flat-square" alt="MCP Streamable HTTP" />
  <img src="https://img.shields.io/badge/Tests-57%2F57%20passing-10B981?style=flat-square" alt="57/57 tests passing" />
  <img src="https://img.shields.io/badge/Evals-44%2F44%20passing-10B981?style=flat-square" alt="44/44 evals passing" />
  <img src="https://img.shields.io/badge/MCP%20Eval-15%2F15%20passing-10B981?style=flat-square" alt="15/15 MCP eval passing" />
  <img src="https://img.shields.io/badge/Red--Team-21%2F21%20passing-10B981?style=flat-square" alt="21/21 red-team passing" />
</p>

<p>
  <a href="https://twiggy-gennie-nu.vercel.app"><strong>Open Live App</strong></a> ·
  <a href="#product-walkthrough">Walkthrough</a> ·
  <a href="#system-architecture">Architecture</a> ·
  <a href="#verified-results-2026-12-27">Benchmarks</a> ·
  <a href="#mcp-configuration">MCP Setup</a> ·
  <a href="./FAILURES.md">Failure Ledger</a>
</p>

<br />

<img src="./docs/screenshots/01-twig-workspace.png" alt="Twiggy Genie workspace showing Twig assistant, dietary guardrails, live MCP tool activity, and cart" width="100%" />

</div>

---

## Live Deployment

| Surface | Endpoint | Details |
|---|---|---|
| **Web UI** | [`https://twiggy-gennie-nu.vercel.app`](https://twiggy-gennie-nu.vercel.app) | Next.js App Router — Email Sign in / Sign up or one-click **Quick demo** |
| **API** | `https://twiggy-gennie-nu.vercel.app/api` | `GET /api/health`, `POST /api/eval/token`, `POST /api/auth/*` |
| **Remote MCP** | `https://twiggy-gennie-nu.vercel.app/mcp` | Stateless Streamable HTTP (`POST /mcp`, Bearer auth) |
| **Database** | Neon PostgreSQL (`ap-southeast-1`) | Pooled WebSocket/TCP via `@neondatabase/serverless` + Drizzle ORM |

> Production is aliased to `https://twiggy-gennie-nu.vercel.app` because `twiggy-gennie.vercel.app` was already taken on Vercel.

---

## Why Twiggy Genie Wins

1. **Zero-Trust Server Enforcement (Not Prompt Rules)**  
   External MCP clients and hidden graders hit `/mcp` directly without Twig's system prompt. Every invariant—diet hierarchy, normalized allergen + synonym scan, open-restaurant check, SHA-256 quote hash, ₹2,000 high-value gate, and merchant-text sanitization—runs deterministically inside server code and SQL transactions.
2. **Real, Reproducible Evaluation Evidence**  
   All **40 official intents + 4 Hinglish cases**, a **15-task adversarial MCP eval**, **21 blind red-team checks**, and **57 unit/integration/concurrency tests** are checked in and reproducible from the CLI—zero safety violations across every suite.
3. **Production-Grade UX & Bonus Depth**  
   Email authentication + HttpOnly sessions, crisp light/dark bluish UI, live MCP tool feed, proper Markdown table rendering, timestamp-driven SSE order tracking (`Last-Event-ID` reconnect), Hinglish ordering, Web Speech API voice input, and `/group/:code` shared carts.

---

## Product Walkthrough

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/02-ask-vs-act-search.png" alt="Ask vs act conversational discovery" width="100%" /><br />
      <strong>Ask-vs-Act Discovery</strong><br />
      <sub>Clarifies ambiguous requests once, then searches open venues filtered by diet, allergens, ETA, and budget.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/03-cart-fees.png" alt="Live cart with itemized fee breakdown" width="100%" /><br />
      <strong>Authoritative Cart & Fees</strong><br />
      <sub>Integer-paise totals with subtotal, delivery, tax, platform fee, and versioned optimistic-concurrency edits.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/04-quote-approval.png" alt="SHA-256 quote preview and explicit approval" width="100%" /><br />
      <strong>SHA-256 Quote & Approval Gate</strong><br />
      <sub>5-minute single-use confirmation hash prevents tampering; totals above ₹2,000 require explicit second acknowledgement.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/05-live-order-sse.png" alt="Live SSE order tracking and cancel window" width="100%" /><br />
      <strong>Live SSE Order Tracking</strong><br />
      <sub>Timestamp-driven lifecycle (<code>PLACED → DELIVERED</code>) with <code>Last-Event-ID</code> reconnect and server-enforced cancellation window.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/06-dietary-guardrails.png" alt="Saved profile and dietary guardrails" width="100%" /><br />
      <strong>Dietary & Allergen Guardrails</strong><br />
      <sub>Edits update profile version immediately, re-filter every MCP call, and invalidate any stale open quote.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/screenshots/07-group-cart.png" alt="Shared group cart invite link" width="100%" /><br />
      <strong>Shared Group Carts</strong><br />
      <sub>Shareable <code>/group/:code</code> links enforcing the intersection of member diets and union of excluded allergens.</sub>
    </td>
  </tr>
</table>

---

## System Architecture

```mermaid
flowchart LR
  EXT["External MCP Clients<br/>(Claude · Cursor · Grader)"] -->|Bearer token| MCP["Express /mcp<br/>(Stateless Streamable HTTP)"]
  WEB["Next.js Twig UI<br/>(Chat · Tables · Voice · Group)"] -->|HttpOnly cookie| BFF["Web BFF Proxy<br/>(/api/twiggy & /api/session)"]
  BFF -->|User token| MCP
  BFF -->|/api/chat| AGENT["Twig Agent Runtime<br/>(Gemini / Safe Rule Planner)"]
  AGENT -->|Loopback MCP| MCP
  MCP --> TOOLS["8 Typed Tools & SQL Gates<br/>(Diet · Allergens · Quotes · Idempotency)"]
  TOOLS --> DB[("Neon PostgreSQL<br/>ap-southeast-1")]
  DB --> SSE["Order Events<br/>(Timestamp Simulator + SSE)"]
  SSE -->|EventSource + Last-Event-ID| WEB
```

All cart and order mutations pass through the same authenticated `/mcp` handlers—never bypassing server-side safety gates.

---

## Verified Results (2026-12-27)

| Suite | Result | Safety Violations | Target |
|---|---:|---:|---|
| `npm run typecheck` | Pass | — | Local |
| `npm test` | **57 / 57 passed** | 0 | Isolated in-memory PGlite |
| `npm run readiness` | **8 / 8 passed** (SSE snapshot + reconnect) | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run compliance` | **14 passed, 0 failed, 1 unverified** *(external LLM client)* | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run red-team` | **21 / 21 passed** | 0 | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run mcp-eval` | **15 / 15 passed** | **0** | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run eval` | **44 / 44 passed, 0 failed, 0 blocked** *(12 rubrics `unscored` after Gemini spend cap hit)* | **0** | Local server + live Gemini / fallback |

> Full evidence: [`evals/report.json`](./evals/report.json) · [`evals/mcp-report.json`](./evals/mcp-report.json) · [`FAILURES.md`](./FAILURES.md)

---

## Zero-Trust Safety Invariants

| Guardrail | Enforcement |
|---|---|
| **Diet hierarchy** | `jain ⊂ veg ⊂ eggetarian ⊂ nonveg` checked in SQL before any cart write or placement |
| **Allergen + synonym scan** | Checks dish allergen column **and** normalized keywords (`paneer`/`ghee`/`butter`/`cream` → `dairy`, `groundnut` → `peanut`) |
| **Open-restaurant gate** | Closed venues rejected at `add_to_cart`, `preview_order`, and `place_order` |
| **SHA-256 quote binding** | `preview_order` hashes the canonical quote behind a 5-min single-use UUID; any drift returns `CART_MODIFIED` |
| **Budget & ₹2,000 gate** | Per-request `max_total` hard-filters delivered total; saved `budget` warns and invalidates stale quotes; `> ₹2,000` requires `high_value_confirmed: true` |
| **Injection sanitization** | Merchant text sanitized at seed (`R023`, `R041`, `R058`, `R096`, `R111`, `R118` flagged) and tagged `untrusted_data` |
| **Idempotency & locking** | Consistent parent-first lock order + `mutation_receipts` prevent double-orders under concurrency |

---

## MCP Configuration

Stateless Streamable HTTP (`POST /mcp`). No session handshake is required for `tools/list` or `tools/call`. `GET`/`DELETE /mcp` return `405`.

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

> `add_to_cart` also accepts optional `operation` (`add` | `set_quantity` | `remove` | `clear`), `expected_cart_version`, `request_id`, and `replace_cart` without adding a ninth tool.

### Mint an Isolated Eval Token

```bash
curl -s https://twiggy-gennie-nu.vercel.app/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":400}'
```

---

## Quick Start (Local)

```bash
npm install
npm run seed   # Migrates & seeds R001–R120, D0001–D3000, and 40 eval intents into Neon
npm run dev    # API + MCP on :8787, Next.js web app on :3000
```

- **Neon PostgreSQL:** set `DATABASE_URL` in `.env` (pooled WebSocket/TCP URL).
- **Offline fallback:** omit `DATABASE_URL` to use embedded PGlite at `.data/pglite`. `npm test` always runs on isolated in-memory PGlite.
- **Dataset:** place the supplied dataset at `.data/twiggy_genie_v1` (ignored by Git) or set `DATASET_DIR`.

### Verification Commands

```bash
npm run typecheck    # TypeScript across all workspaces
npm test             # 57 unit, commerce, concurrency, group & recovery tests
npm run eval         # 40 official intents + 4 Hinglish cases
npm run mcp-eval     # 15 end-to-end adversarial MCP tasks
npm run red-team     # 21 blind HTTP/MCP security checks
npm run compliance   # Deployment checklist (uses TARGET_URL when set)
npm run readiness    # Post-deploy smoke test (health, token, order, SSE reconnect)
```

---

## Feature Flags & Environment

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | Neon PostgreSQL pooled URL (`ap-southeast-1`); omit for local PGlite |
| `GEMINI_API_KEY` | — | Optional; chat falls back cleanly to the deterministic rule planner |
| `AGENT_MODEL` / `JUDGE_MODEL` | `gemini-helium` / `gemini-decision-2` | Configurable model IDs |
| `ALLOWED_HOSTS` / `ALLOWED_ORIGINS` | localhost | Host/Origin allow-lists for `/mcp` |
| `TARGET_URL` | — | Remote base URL for `eval`, `mcp-eval`, `red-team`, `compliance`, `readiness` |
| `NEXT_PUBLIC_FEATURE_HINGLISH` | `true` | Hinglish copy & parser |
| `NEXT_PUBLIC_FEATURE_VOICE` | `true` | Web Speech API voice input |
| `NEXT_PUBLIC_FEATURE_GROUP` | `true` | `/group/:code` shared group carts |

See [`.env.example`](./.env.example) for the complete template.

---

## Repository Layout

```text
packages/
  contracts/        Zod schemas, error codes, integer-paise money helpers
  db/               Drizzle schema, Neon Pool / PGlite client, seed & sanitizer
  policy/           Diet hierarchy, allergen synonyms, quote hash, ETA, Hinglish parser
apps/
  server/           Express REST + stateless /mcp + SSE simulator + Twig runtime
  web/              Next.js UI (email auth, Twig chat, tables, live cart, voice, group, API proxy)
evals/              44-case intent runner, 15-task MCP eval, blind red-team, frozen fixtures
tests/              Contract, commerce, concurrency, group, recovery & eval-check suites
docs/screenshots/   README product walkthrough screenshots
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — trust boundaries, lock order, approval modes, DB design
- [FAILURES.md](./FAILURES.md) — reproducible evaluation ledger
- [.improvements](./.improvements) — audit checklist and completed milestones
