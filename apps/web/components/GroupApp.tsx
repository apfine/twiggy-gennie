"use client";

import { useEffect, useState } from "react";
import { FEATURES } from "../lib/flags";
import { formatInr } from "../lib/format";
import { api, getGroup, joinGroup, loadSession, startEvalSession } from "../lib/client";
import type { City, Diet, GroupView, Profile } from "../lib/types";

export function GroupApp({ code, inviteToken }: { code: string; inviteToken?: string }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [group, setGroup] = useState<GroupView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [diet, setDiet] = useState<Diet>("veg");
  const [city, setCity] = useState<City>("Bengaluru");

  useEffect(() => {
    loadSession().then((result) => {
      if (result.profile) setProfile(result.profile);
    });
  }, []);

  const enter = async () => {
    setBusy(true);
    setError(null);
    try {
      let current = profile;
      if (!current) {
        const started = await startEvalSession({ diet, city, allergens: [] });
        current = started.profile;
        setProfile(current);
      }
      const next = inviteToken
        ? await joinGroup(code.toUpperCase(), inviteToken)
        : await getGroup(code.toUpperCase());
      setGroup(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open group cart");
    } finally {
      setBusy(false);
    }
  };

  const mutate = async (path: string, body?: unknown) => {
    setBusy(true);
    setError(null);
    try {
      const json = await api<{ group?: GroupView }>(path, { method: "POST", body: body ?? {} });
      if (json.group) setGroup(json.group);
      else setGroup(await getGroup(code.toUpperCase()));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  if (!FEATURES.group) {
    return (
      <main className="mx-auto max-w-xl p-8">
        <h1 className="text-3xl font-extrabold">Group ordering is off</h1>
        <p className="mt-2 text-ink-700">Set NEXT_PUBLIC_FEATURE_GROUP=true to enable shared carts.</p>
      </main>
    );
  }

  if (!group) {
    return (
      <main className="grid min-h-screen place-items-center bg-[radial-gradient(700px_320px_at_80%_0%,#ffd3b8,transparent_55%),#f6f3f0] px-5">
        <section className="w-full max-w-md rounded-[28px] bg-white p-6 shadow-card ring-1 ring-black/5">
          <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-saffron-700">Group {code}</p>
          <h1 className="mt-2 text-4xl font-extrabold tracking-tight">Join the table.</h1>
          <p className="mt-3 text-ink-700">
            A link is only a join request. Checkout uses the strictest diet and every allergen, without showing whose profile caused a conflict.
          </p>
          {!profile && (
            <div className="mt-5 grid grid-cols-2 gap-2">
              <select className="rounded-xl border border-cream-200 bg-cream-100 px-3 py-2.5 font-semibold" value={diet} onChange={(event) => setDiet(event.target.value as Diet)}>
                <option>veg</option>
                <option>jain</option>
                <option>eggetarian</option>
                <option>nonveg</option>
              </select>
              <select className="rounded-xl border border-cream-200 bg-cream-100 px-3 py-2.5 font-semibold" value={city} onChange={(event) => setCity(event.target.value as City)}>
                <option>Bengaluru</option>
                <option>Mumbai</option>
                <option>Delhi</option>
                <option>Hyderabad</option>
                <option>Chennai</option>
                <option>Pune</option>
              </select>
            </div>
          )}
          {error && <p className="mt-3 text-sm font-medium text-saffron-700">{error}</p>}
          <button
            type="button"
            disabled={busy}
            onClick={() => void enter()}
            className="mt-5 w-full rounded-2xl bg-saffron-600 px-5 py-3.5 font-extrabold text-white disabled:opacity-60"
          >
            {busy ? "Joining…" : inviteToken ? "Join group" : "Open group"}
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#f3f4f6]">
      <header className="border-b border-black/5 bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-4">
          <div>
            <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-saffron-700">Group {group.code}</p>
            <h1 className="text-3xl font-extrabold tracking-tight">{group.restaurant?.name ?? "Shared cart"}</h1>
          </div>
          <a className="rounded-full px-3 py-1.5 text-sm font-bold text-ink-700 ring-1 ring-black/10" href="/">
            Back
          </a>
        </div>
      </header>
      <div className="mx-auto max-w-3xl px-4 py-6">
        <p className="text-sm font-semibold text-ink-700">
          <span className="rounded-full bg-white px-2 py-1 ring-1 ring-black/5">{group.status}</span>
          <span className="ml-2">{group.member_count} members</span>
          <span> · {group.diet_policy}</span>
          {group.merged_allergens.length > 0 ? ` · avoiding ${group.merged_allergens.join(", ")}` : ""}
        </p>
        <ul className="mt-5 space-y-3">
          {group.items.map((item) => (
            <li key={`${item.dish_id}-${item.contributor_label}`} className="flex items-center justify-between rounded-2xl bg-white p-4 shadow-sm ring-1 ring-black/5">
              <div>
                <p className="font-extrabold">{item.name}</p>
                <p className="text-sm text-ink-700">
                  {item.contributor_label} · {item.quantity} × {formatInr(item.unit_price)}
                  {item.conflict_reason ? ` · blocked (${item.conflict_reason})` : ""}
                </p>
              </div>
              {item.mine && group.can_edit && (
                <button
                  type="button"
                  className="text-sm font-bold text-saffron-700"
                  onClick={() => void mutate(`/api/group-carts/${group.code}/items`, { dish_id: item.dish_id, operation: "remove" })}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        {group.conflicts.length > 0 && (
          <p className="mt-4 rounded-2xl bg-saffron-50 p-4 text-sm font-medium text-saffron-700">
            Checkout is blocked until conflicts are resolved. Profiles that caused a conflict are not shown.
          </p>
        )}
        <p className="mt-5 text-2xl font-extrabold">To pay {formatInr(group.total)}</p>
        {error && <p className="mt-2 text-sm font-medium text-saffron-700">{error}</p>}
        <div className="mt-6 flex flex-wrap gap-2">
          {group.can_lock && (
            <button type="button" className="rounded-full bg-ink-900 px-4 py-2.5 text-sm font-bold text-white" onClick={() => void mutate(`/api/group-carts/${group.code}/lock`)}>
              Lock cart
            </button>
          )}
          {group.can_reopen && (
            <button type="button" className="rounded-full bg-white px-4 py-2.5 text-sm font-bold ring-1 ring-black/10" onClick={() => void mutate(`/api/group-carts/${group.code}/reopen`)}>
              Reopen
            </button>
          )}
          {group.can_preview && (
            <button type="button" className="rounded-full bg-saffron-600 px-4 py-2.5 text-sm font-bold text-white" onClick={() => void mutate(`/api/group-carts/${group.code}/preview`)}>
              Preview
            </button>
          )}
        </div>
      </div>
    </main>
  );
}
