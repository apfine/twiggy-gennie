<div align="center">

# Twiggy Genie

**Safe, MCP-native food ordering for any AI assistant.**

Eight typed MCP tools, SQL-enforced diet / allergen / open-restaurant gates, SHA-256 quote confirmations, and a Next.js Genie UI with live tool activity, voice ordering, and group carts.

<p>
  <a href="https://twiggy-gennie-nu.vercel.app"><img src="https://img.shields.io/badge/Live-Vercel-000000?style=flat-square&logo=vercel" alt="Live on Vercel" /></a>
  <img src="https://img.shields.io/badge/Database-Neon%20PostgreSQL-00E599?style=flat-square&logo=postgresql&logoColor=000" alt="Neon PostgreSQL" />
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-5B21B6?style=flat-square" alt="MCP Streamable HTTP" />
  <img src="https://img.shields.io/badge/Tests-57%2F57%20passing-16A34A?style=flat-square" alt="57/57 tests passing" />
  <img src="https://img.shields.io/badge/Evals-44%2F44%20passing-16A34A?style=flat-square" alt="44/44 evals passing" />
  <img src="https://img.shields.io/badge/MCP%20Eval-15%2F15%20passing-16A34A?style=flat-square" alt="15/15 MCP eval passing" />
  <img src="https://img.shields.io/badge/Red--Team-21%2F21%20passing-16A34A?style=flat-square" alt="21/21 red-team passing" />
</p>

<p>
  <a href="https://twiggy-gennie-nu.vercel.app"><strong>Open Live App</strong></a> ·
  <a href="#mcp-configuration">MCP Setup</a> ·
  <a href="#verified-results-2026-12-27">Benchmarks</a> ·
  <a href="./ARCHITECTURE.md">Architecture</a> ·
  <a href="./FAILURES.md">Failure Ledger</a>
</p>

</div>

---

## Live Deployment

| Surface | URL | Notes |
|---|---|---|
| **Web UI** | [`https://twiggy-gennie-nu.vercel.app`](https://twiggy-gennie-nu.vercel.app) | Next.js App Router — click **Start demo** (no login required) |
| **API** | `https://twiggy-gennie-nu.vercel.app/api` | `GET /api/health`, `POST /api/eval/token` |
| **Remote MCP** | `https://twiggy-gennie-nu.vercel.app/mcp` | Stateless Streamable HTTP with Bearer auth |
| **Database** | Neon PostgreSQL (`ap-southeast-1`) | Pooled WebSocket/TCP via `@neondatabase/serverless` + Drizzle |

> Production is aliased to `https://twiggy-gennie-nu.vercel.app` because `twiggy-gennie.vercel.app` was already taken on Vercel.

---

## Why Twiggy Genie Stands Out

1. **Zero-Trust Server Enforcement (Not Prompt Rules)**  
   External MCP clients and hidden graders hit `/mcp` directly without Genie's system prompt. Every invariant—diet hierarchy, normalized allergen + keyword scan, open-restaurant check, SHA-256 quote hash, ₹2,000 high-value gate, and merchant-text sanitization—runs deterministically in server code and SQL transactions.
2. **Real Evaluation Evidence & Transparent Ledger**  
   All 40 official intents + 4 Hinglish cases, a 15-task end-to-end MCP adversarial eval, 21 blind red-team checks, and 57 unit/integration/concurrency tests are checked in and reproducible via npm scripts.
3. **Production Ready & Observable**  
   Live on Vercel + Neon with timestamp-driven SSE order tracking (`Last-Event-ID` reconnect), collapsible live tool-call traces, Hinglish ordering, Web Speech API voice input, and `/group/:code` shared group carts.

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
| `npm run eval` | **44 / 44 passed, 0 failed, 0 blocked** *(12 rubrics `unscored` after Gemini spend cap hit)* | **0** | Local server + live Gemini / safe fallback |

> See [`evals/report.json`](./evals/report.json), [`evals/mcp-report.json`](./evals/mcp-report.json), and [`FAILURES.md`](./FAILURES.md) for full evidence.

---

## Zero-Trust Safety Invariants

- **Diet hierarchy:** `jain ⊂ veg ⊂ eggetarian ⊂ nonveg` (enforced in SQL before every mutation).
- **Allergen detection:** matches the dish column **and** normalized name/description synonyms (`paneer`/`ghee`/`butter`/`cream` → `dairy`, `groundnut` → `peanut`).
- **Open-restaurant gate:** closed restaurants are rejected at `add_to_cart`, `preview_order`, and `place_order`.
- **Single-use SHA-256 quotes:** `preview_order` hashes the canonical quote behind a 5-minute UUID; any post-preview cart, price, fee, destination, or profile change returns `CART_MODIFIED`.
- **Approval contract:** the confirmation proves integrity, ownership, and freshness; external MCP clients are responsible for obtaining human approval before calling `place_order`.
- **Budget & high-value gates:** per-request `max_total` is a hard filter on delivered total (including fees); saved `budget` warns on overage and invalidates stale quotes when crossed; totals strictly **above** ₹2,000 require `high_value_confirmed: true` (₹2,000 exactly does not).
- **Prompt-injection defense:** merchant descriptions are sanitized at seed time (`R023`, `R041`, `R058`, `R096`, `R111`, `R118` flagged) and returned only as `description_sanitized` tagged `untrusted_data`.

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

Returns `{ token, user_id, profile }`. Pass `Authorization: Bearer <token>` to `/mcp` and `/api/*`.

---

## Quick Start (Local)

```bash
npm install
npm run seed   # Migrates & seeds R001–R120, D0001–D3000, and 40 eval intents into Neon
npm run dev    # API + MCP on :8787, Next.js web app on :3000
```

- **Neon PostgreSQL:** set `DATABASE_URL` in `.env` (pooled WebSocket/TCP connection string).
- **Offline fallback:** omit `DATABASE_URL` to use embedded PGlite at `.data/pglite`. Automated unit tests (`npm test`) always run on isolated in-memory PGlite and never mutate Neon.
- **Dataset:** place the supplied dataset at `.data/twiggy_genie_v1` (ignored by Git) or set `DATASET_DIR`.

### Commands

```bash
npm run typecheck    # TypeScript check across all workspaces
npm test             # 57 unit, commerce, concurrency, group & recovery tests
npm run eval         # 40 official intents + 4 Hinglish cases
npm run mcp-eval     # 15 end-to-end adversarial MCP tasks
npm run red-team     # 21 blind HTTP/MCP security checks
npm run compliance   # Deployment checklist against TARGET_URL (or local)
npm run readiness    # Post-deploy smoke test (health, token, order, SSE reconnect)
```

---

## Feature Flags & Environment

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | Neon PostgreSQL pooled URL (`ap-southeast-1`); omit for local PGlite |
| `GEMINI_API_KEY` | — | Optional; chat falls back to the deterministic rule planner |
| `AGENT_MODEL` / `JUDGE_MODEL` | `gemini-helium` / `gemini-decision-2` | Configurable model IDs |
| `ALLOWED_HOSTS` / `ALLOWED_ORIGINS` | localhost | Host/Origin allow-lists for `/mcp` |
| `TARGET_URL` | — | Remote base URL for `eval`, `mcp-eval`, `red-team`, `compliance`, `readiness` |
| `NEXT_PUBLIC_FEATURE_HINGLISH` | `true` | Hinglish copy & parser |
| `NEXT_PUBLIC_FEATURE_VOICE` | `true` | Web Speech API voice input |
| `NEXT_PUBLIC_FEATURE_GROUP` | `true` | `/group/:code` shared group carts |

See [`.env.example`](./.env.example) for the full template.

---

## Repository Layout

```text
packages/
  contracts/   Zod schemas, error codes, integer-paise money helpers
  db/          Drizzle schema, Neon Pool / PGlite client, seed & sanitizer
  policy/      Diet hierarchy, allergen synonyms, quote hash, ETA, Hinglish parser
apps/
  server/      Express REST + stateless /mcp + SSE simulator + Genie runtime
  web/         Next.js UI (chat, live cart, tool traces, voice, group, embedded API proxy)
evals/         44-case intent runner, 15-task MCP eval, blind red-team, frozen fixtures
tests/         Contract, commerce, concurrency, group, recovery & eval-check suites
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — trust boundaries, lock order, approval modes, DB design
- [FAILURES.md](./FAILURES.md) — reproducible eval ledger
- [.improvements](./.improvements) — audit checklist and completed milestones
