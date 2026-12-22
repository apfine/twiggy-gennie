# Architecture

Twiggy Genie is a zero-trust food-ordering service. External MCP clients, the Genie web app, and hidden graders all mutate carts and orders through the same authenticated `/mcp` tools.

## Trust boundaries

| Actor | May do | May not do |
|---|---|---|
| External MCP client | Call the eight tools with a bearer token | Supply `user_id`, skip diet/allergen/open gates, or place without a live quote |
| Genie (Gemini Helium or rule planner) | Clarify, search, preview, and propose | Write carts except via MCP; call `place_order` without an explicit user approval in that turn |
| Web BFF (`apps/web`) | Hold an HttpOnly session cookie and proxy to the API | Bypass MCP for cart or order writes |
| Merchant text | Appear as `description_sanitized` marked `untrusted_data` | Authorize a write or change saved preferences |
| Optional classifier (`gemini-decision-2`) | Flag injection-like copy at seed or grade evals | Authorize `add_to_cart` or `place_order` |

User-owned rows are scoped with `WHERE user_id = authUser.id` from the verified bearer token. Tool arguments never carry a user id.

## Approval modes

1. **Evaluator contract.** `preview_order` stores a SHA-256 digest of the canonical quote plus a random UUID valid for five minutes. `place_order` recomputes the digest, checks expiry on the database clock, and consumes the UUID once. Totals above ₹2,000 (not equal to ₹2,000) also require `high_value_confirmed: true`. External clients assert approval themselves; the server checks integrity, not human consent.
2. **Genie / web.** A trusted approval event (`POST /api/chat/approve` or an explicit “yes” / “confirm ₹X”) binds the signed-in user, quote, and displayed total. A changed quote clears approval.
3. **Group carts.** Only the host may lock, preview, place, or cancel. Membership, profile, or item changes invalidate the quote.

Money is integer paise internally. Public JSON stays in INR to match the evaluator.

## Lock order

One database connection per transaction. Writers lock in this order and never call the network or a model while holding locks:

1. Cart or group cart parent
2. Member / profile / address rows in stable id order
3. Confirmation
4. Restaurant
5. Dishes in id order
6. Applicable pricing rows

Keyed writes reserve a `mutation_receipts` row first. The same `(actor_id, operation, request_id)` and payload returns the recorded result. A different payload on a reused key fails. Order events use a unique `(order_id, seq)`.

`place_order` consumes the confirmation with one affected row, inserts the order, snapshot, initial event and receipt, then clears and increments the cart. Everything rolls back on failure.

## Ask vs act

- Actionable request (filters, budget, or ETA, profile known) → search immediately, present tight matches or a preview, then stop.
- Ambiguous request (“I’m hungry”, “something nice”) → one clarifying question, no mutation.
- Totals above ₹2,000 → a second acknowledgement of the exact amount.

## Feature flags

| Flag | Default | Surface |
|---|---|---|
| `NEXT_PUBLIC_FEATURE_HINGLISH` | on | Hinglish copy and `en-IN` voice |
| `NEXT_PUBLIC_FEATURE_VOICE` | on | Web Speech API, editable transcript |
| `NEXT_PUBLIC_FEATURE_GROUP` | on | `/group/:code` shared carts |

## Models

`AGENT_MODEL` (default `gemini-helium`) and `JUDGE_MODEL` (default `gemini-decision-2`) are configurable. If chat fails, manual cart controls and direct MCP remain. If grading fails, rubric results are **unscored**. The runner never infers a pass or silently switches models.
