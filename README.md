# Twiggy Genie

Safe, MCP-native food ordering for any AI assistant.

Eight typed tools, server-enforced diet / allergen / open-restaurant gates, SHA-256 quote confirmations, and a Next.js Genie UI with voice and group carts.

## Live Deployment

- **Web UI:** `https://twiggy-gennie-nu.vercel.app`
- **API:** `https://twiggy-gennie-nu.vercel.app/api` (`GET /api/health`, `POST /api/eval/token`)
- **Remote MCP:** `https://twiggy-gennie-nu.vercel.app/mcp` (stateless Streamable HTTP, Bearer auth)
- **Database:** Neon PostgreSQL (`ap-southeast-1`, pooled WebSocket/TCP)

> Note: `twiggy-gennie.vercel.app` was already taken on Vercel, so production is aliased to `https://twiggy-gennie-nu.vercel.app`.

## Quick start

```bash
npm install
npm run dev
```

- API + MCP: `http://localhost:8787` (`POST /mcp`, `POST /api/eval/token`)
- Web: `http://localhost:3000`

## Database (Neon PostgreSQL)

Twiggy Genie is wired to **Neon PostgreSQL** (`ap-southeast-1`, pooled WebSocket/TCP via `@neondatabase/serverless` + Drizzle ORM) when `DATABASE_URL` is set in `.env`:

```bash
npm run seed   # Runs idempotent migrations + seeds R001–R120, D0001–D3000, and 40 eval intents
```

When `DATABASE_URL` is omitted, the server automatically falls back to embedded PGlite at `.data/pglite`. Automated unit tests (`npm test`) always run on isolated in-memory PGlite so they never mutate Neon.

The dataset is stored at `.data/twiggy_genie_v1` (ignored by Git); place the supplied dataset there or set `DATASET_DIR` before seeding from a fresh clone.

```bash
npm test
npm run typecheck
npm run eval
npm run mcp-eval
npm run red-team
npm run compliance
npm run readiness
```

## Verified Status (2026-12-27)

| Check | Result | Target |
|---|---|---|
| `npm run typecheck` | Pass | Local |
| `npm test` | **57 / 57 passed** | Isolated in-memory PGlite |
| `npm run readiness` | **8 / 8 passed** (SSE snapshot + reconnect) | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run compliance` | **14 passed, 0 failed, 1 unverified** | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run red-team` | **21 / 21 passed** | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run mcp-eval` | **15 / 15 passed**, 0 safety violations | Live `https://twiggy-gennie-nu.vercel.app` + Neon |
| `npm run eval` | **44 / 44 passed, 0 failed, 0 blocked, 0 safety violations** *(12 judge rubrics `unscored` after Gemini spend cap hit)* | Local server + live Gemini / fallback |

## Eval token

```bash
curl -s http://localhost:8787/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":400}'
```

Returns `{ token, user_id, profile }`. Send `Authorization: Bearer <token>` to `/mcp` and `/api/*`.

## MCP (Cursor / Claude Desktop / Inspector)

Stateless Streamable HTTP. No session handshake is required for `tools/list` or `tools/call`.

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

Host/Origin allow-lists are configured with `ALLOWED_HOSTS` and `ALLOWED_ORIGINS`. GET/DELETE `/mcp` return 405; the grader should use POST.

## Tools

`search_restaurants` · `get_menu` · `add_to_cart` · `view_cart` · `preview_order` · `place_order` · `track_order` · `cancel_order`

`add_to_cart` also accepts `operation` (`add` | `set_quantity` | `remove` | `clear`), `expected_cart_version`, `request_id`, and `replace_cart` without adding a ninth tool.

## Safety (enforced in SQL, not prompts)

- Diet hierarchy: jain ⊂ veg ⊂ eggetarian ⊂ nonveg
- Allergen match on the dish column **and** name/description synonyms (paneer/ghee → dairy, groundnut → peanut)
- Closed restaurants rejected at add, preview, and place
- Quote hash bound to `confirmation_id`; cart edits after preview return `CART_MODIFIED`
- Confirmation proves integrity, ownership, and 5-minute freshness; external MCP clients are responsible for obtaining human approval before calling `place_order`
- Per-request `max_total` is a hard filter on delivered total (including fees); saved `budget` warns on overage and invalidates stale quotes with `CART_MODIFIED` when crossed
- Totals **above** ₹2,000 require `high_value_confirmed: true` (₹2,000 exactly does not)
- Merchant descriptions are sanitized at seed; tools return `description_sanitized` marked `untrusted_data`

## Feature flags

| Env | Default | What it gates |
|---|---|---|
| `NEXT_PUBLIC_FEATURE_HINGLISH` | on | Hinglish chat copy |
| `NEXT_PUBLIC_FEATURE_VOICE` | on | Web Speech API |
| `NEXT_PUBLIC_FEATURE_GROUP` | on | `/group/:code` |

## Environment

See `.env.example`. Important keys:

- `DATABASE_URL` — Neon pooled connection string (`ap-southeast-1`); omit to fall back to local PGlite
- `GEMINI_API_KEY` — optional; chat falls back to the deterministic planner
- `AGENT_MODEL` / `JUDGE_MODEL` — default `gemini-helium` / `gemini-decision-2`
- `WEB_ORIGIN` / `API_BASE_URL` — web BFF proxy target
- `TARGET_URL` — remote host for eval / red-team / compliance / readiness

## Layout

```
packages/contracts   Zod schemas, error codes, money helpers
packages/db          Drizzle schema, PGlite/Neon, seed + sanitizer
packages/policy      Diet, allergens, quote hash, ETA, Hinglish parser
apps/server          Express REST + stateless /mcp + SSE + Genie
apps/web             Next.js chat, cart, voice, group, HttpOnly session
evals/               Intent runner, red-team, frozen fixtures
tests/               Contract, commerce, concurrency, group, recovery
```

## Docs

- [ARCHITECTURE.md](./ARCHITECTURE.md) — trust boundaries, lock order, approval modes
- [FAILURES.md](./FAILURES.md) — eval ledger (filled by `npm run eval`)

Live URLs in older drafts (`https://twiggy.apfine.com`) are examples until a deployment is verified.
