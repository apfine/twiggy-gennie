"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { FEATURES } from "../lib/flags";
import { formatEta, formatInr } from "../lib/format";
import {
  api,
  callTool,
  getGroup,
  joinGroup,
  loadSession,
  loginSession,
  startEvalSession,
} from "../lib/client";
import type { City, Diet, GroupView, Order, Preview, Profile, SearchRestaurant } from "../lib/types";

const CITIES: City[] = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];

interface MenuDish {
  dish_id: string;
  name: string;
  unit_price: number;
  veg_type: string;
  jain_friendly: boolean;
  allergens: string[];
  safe_for_user: boolean;
  orderable: boolean;
}

export function GroupApp({ code, inviteToken }: { code: string; inviteToken?: string }) {
  const upperCode = code.toUpperCase();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [booting, setBooting] = useState(true);
  const [group, setGroup] = useState<GroupView | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [placedOrder, setPlacedOrder] = useState<Order | null>(null);
  const [highValueAck, setHighValueAck] = useState(false);

  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [authMode, setAuthMode] = useState<"demo" | "login">("demo");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [diet, setDiet] = useState<Diet>("veg");
  const [city, setCity] = useState<City>("Bengaluru");
  const [allergens, setAllergens] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchRestaurant[]>([]);
  const [menuDishes, setMenuDishes] = useState<MenuDish[]>([]);
  const [loadingMenu, setLoadingMenu] = useState(false);

  useEffect(() => {
    const saved = window.localStorage.getItem("twiggy-theme");
    const next =
      saved === "dark" || saved === "light"
        ? saved
        : window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
  }, []);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    window.localStorage.setItem("twiggy-theme", next);
  };

  useEffect(() => {
    if (inviteToken && typeof window !== "undefined") {
      setInviteLink(`${window.location.origin}/group/${upperCode}?invite=${encodeURIComponent(inviteToken)}`);
    }
  }, [inviteToken, upperCode]);

  const loadDishes = useCallback(async (g: GroupView, q = "") => {
    if (!g.can_edit) return;
    setLoadingMenu(true);
    try {
      if (g.restaurant?.id) {
        const res = await callTool<{ dishes: MenuDish[] }>("get_menu", {
          restaurant_id: g.restaurant.id,
        });
        const filtered = (res.dishes ?? []).filter(
          (d) => d.orderable && (!q.trim() || d.name.toLowerCase().includes(q.trim().toLowerCase())),
        );
        setMenuDishes(filtered.slice(0, 12));
        setSearchHits([]);
      } else {
        const res = await callTool<{ results: SearchRestaurant[] }>("search_restaurants", {
          ...(q.trim() ? { query: q.trim() } : {}),
          limit: 6,
        });
        setSearchHits(res.results ?? []);
        setMenuDishes([]);
      }
    } catch {
      // Non-fatal: user can retry search.
    } finally {
      setLoadingMenu(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadSession()
      .then(async (res) => {
        if (cancelled) return;
        if (res.profile) {
          setProfile(res.profile);
          setCity(res.profile.city);
          setDiet(res.profile.diet);
          setAllergens(res.profile.allergens.join(", "));
          try {
            const existing = await getGroup(upperCode);
            if (!cancelled) {
              setGroup(existing);
              void loadDishes(existing);
            }
          } catch {
            // User may not have joined yet; show join card.
          }
        }
      })
      .finally(() => {
        if (!cancelled) setBooting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [upperCode, loadDishes]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2600);
  };

  const enter = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let current = profile;
      if (!current) {
        if (authMode === "login") {
          const res = await loginSession({ email: email.trim(), password });
          if (!res.profile) throw new Error("Could not sign in.");
          current = res.profile;
        } else {
          const started = await startEvalSession({
            diet,
            city,
            allergens: allergens
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          });
          current = started.profile;
        }
        setProfile(current);
      }
      const next = inviteToken
        ? await joinGroup(upperCode, inviteToken)
        : await getGroup(upperCode);
      setGroup(next);
      setPreview(null);
      void loadDishes(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open group cart");
    } finally {
      setBusy(false);
    }
  };

  const refreshGroup = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await getGroup(upperCode);
      setGroup(next);
      void loadDishes(next, searchQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not refresh group");
    } finally {
      setBusy(false);
    }
  };

  const mutateItem = async (
    dishId: string,
    operation: "add" | "set_quantity" | "remove",
    quantity?: number,
  ) => {
    if (!group) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ group: GroupView }>(`/api/group-carts/${group.code}/items`, {
        method: "POST",
        body: { dish_id: dishId, operation, ...(quantity !== undefined ? { quantity } : {}) },
      });
      setGroup(res.group);
      setPreview(null);
      setHighValueAck(false);
      if (operation === "add") flash("Added to group cart.");
      void loadDishes(res.group, searchQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update item");
    } finally {
      setBusy(false);
    }
  };

  const rotateInviteLink = async () => {
    if (!group) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ invite_token: string; group: GroupView }>(
        `/api/group-carts/${group.code}/invite/rotate`,
        { method: "POST", body: {} },
      );
      setGroup(res.group);
      const url = `${window.location.origin}/group/${group.code}?invite=${encodeURIComponent(res.invite_token)}`;
      setInviteLink(url);
      try {
        await navigator.clipboard.writeText(url);
        flash("New invite link created & copied.");
      } catch {
        flash("New invite link created.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rotate invite link");
    } finally {
      setBusy(false);
    }
  };

  const lockOrReopen = async (action: "lock" | "reopen") => {
    if (!group) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ group: GroupView }>(`/api/group-carts/${group.code}/${action}`, {
        method: "POST",
        body: {},
      });
      setGroup(res.group);
      setPreview(null);
      setHighValueAck(false);
      flash(action === "lock" ? "Group cart locked." : "Group cart reopened for edits.");
      if (action === "reopen") void loadDishes(res.group, searchQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not ${action} group cart`);
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async () => {
    if (!group) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<Preview>(`/api/group-carts/${group.code}/preview`, {
        method: "POST",
        body: {},
      });
      setPreview(res);
      setHighValueAck(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Preview failed");
    } finally {
      setBusy(false);
    }
  };

  const handlePlace = async () => {
    if (!group || !preview) return;
    if (preview.requires_high_value_ack && !highValueAck) {
      setError(`Confirm the exact total above ₹2,000 (${formatInr(preview.total)}) first.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ order: Order; group: GroupView }>(
        `/api/group-carts/${group.code}/place`,
        {
          method: "POST",
          body: {
            confirmation_id: preview.confirmation_id,
            high_value_confirmed: preview.requires_high_value_ack ? highValueAck : false,
          },
        },
      );
      setPlacedOrder(res.order);
      setGroup(res.group);
      setPreview(null);
      setHighValueAck(false);
      flash("Group order placed!");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not place group order");
    } finally {
      setBusy(false);
    }
  };

  const Header = () => (
    <header
      className="px-4 sm:px-6 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
      style={{ background: "var(--surface)", borderColor: "var(--line)" }}
    >
      <div className="flex items-center gap-3 min-w-0">
        <a
          href="/"
          className="w-8 h-8 rounded-xl grid place-items-center shrink-0"
          style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
          aria-label="Twig home"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5">
            <path d="M7 3v7a2 2 0 0 0 2 2h0a2 2 0 0 0 2-2V3" />
            <path d="M9 12v9" />
            <path d="M16 3v18" />
            <path d="M16 3c2 0 3 2 3 5s-1 4-3 4" />
          </svg>
        </a>
        <div className="min-w-0">
          <div className="text-lg font-bold tracking-tight leading-none">
            twig<span style={{ color: "var(--accent)" }}>.</span>
            <span className="ml-2 text-xs font-semibold px-2 py-0.5 rounded-full" style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}>
              Group {upperCode}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[10px] font-medium mt-0.5" style={{ color: "var(--live)" }}>
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--live)" }} />
            Connected to Gennie API
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={toggleTheme}
          className="tg-btn-ghost px-3 py-1.5 rounded-xl text-xs font-semibold"
          style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
        >
          {theme === "dark" ? "Light" : "Dark"}
        </button>
        <a href="/" className="tg-btn-ghost px-3 py-1.5 rounded-xl text-xs font-semibold">
          ← Back to Twig
        </a>
      </div>
    </header>
  );

  if (!FEATURES.group) {
    return (
      <div className="min-h-screen flex flex-col" style={{ background: "var(--canvas)" }}>
        <Header />
        <main className="flex-1 grid place-items-center p-6">
          <div className="tg-card rounded-2xl p-6 max-w-md text-center space-y-2">
            <h1 className="text-xl font-bold">Group ordering is disabled</h1>
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Set <code>NEXT_PUBLIC_FEATURE_GROUP=true</code> to enable shared group carts.
            </p>
          </div>
        </main>
      </div>
    );
  }

  if (booting) {
    return (
      <div className="min-h-screen flex flex-col" style={{ background: "var(--canvas)" }}>
        <Header />
        <main className="flex-1 grid place-items-center">
          <div className="text-sm tg-pulse" style={{ color: "var(--muted)" }}>
            Loading group cart {upperCode}…
          </div>
        </main>
      </div>
    );
  }

  if (!group) {
    return (
      <div className="min-h-screen flex flex-col" style={{ background: "var(--canvas)" }}>
        <Header />
        <main className="flex-1 grid place-items-center p-6">
          <form onSubmit={(e) => void enter(e)} className="tg-card rounded-3xl p-6 sm:p-7 w-full max-w-md space-y-4">
            <div>
              <div className="text-[11px] font-bold tracking-[0.14em] uppercase" style={{ color: "var(--accent-strong)" }}>
                Shared table · {upperCode}
              </div>
              <h1 className="text-2xl font-bold tracking-tight mt-1">Join the group cart</h1>
              <p className="text-xs leading-relaxed mt-1.5" style={{ color: "var(--muted)" }}>
                Checkout automatically enforces the strictest diet and every excluded allergen across all members without exposing anyone&apos;s private profile.
              </p>
            </div>

            {!profile && (
              <>
                <div className="grid grid-cols-2 p-1 rounded-xl text-xs font-semibold" style={{ background: "var(--bubble)", border: "1px solid var(--line)" }}>
                  <button
                    type="button"
                    onClick={() => setAuthMode("demo")}
                    className="py-1.5 rounded-lg"
                    style={authMode === "demo" ? { background: "var(--surface)", color: "var(--text)" } : { color: "var(--muted)" }}
                  >
                    Quick join
                  </button>
                  <button
                    type="button"
                    onClick={() => setAuthMode("login")}
                    className="py-1.5 rounded-lg"
                    style={authMode === "login" ? { background: "var(--surface)", color: "var(--text)" } : { color: "var(--muted)" }}
                  >
                    Email sign in
                  </button>
                </div>

                {authMode === "login" ? (
                  <div className="space-y-3">
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="tg-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                    />
                    <input
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Password"
                      className="tg-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-2.5">
                      <select className="tg-input rounded-xl px-3 py-2.5 text-sm" value={diet} onChange={(e) => setDiet(e.target.value as Diet)}>
                        {DIETS.map((d) => <option key={d} value={d}>{d}</option>)}
                      </select>
                      <select className="tg-input rounded-xl px-3 py-2.5 text-sm" value={city} onChange={(e) => setCity(e.target.value as City)}>
                        {CITIES.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </div>
                    <input
                      type="text"
                      value={allergens}
                      onChange={(e) => setAllergens(e.target.value)}
                      placeholder="Excluded allergens (e.g. peanut, dairy)"
                      className="tg-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                )}
              </>
            )}

            {error && (
              <div className="text-xs px-3.5 py-2.5 rounded-xl" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="tg-btn-primary w-full py-2.5 rounded-xl text-sm font-semibold disabled:opacity-60"
            >
              {busy ? "Opening…" : inviteToken ? "Join group cart" : "Open group cart"}
            </button>
          </form>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col" style={{ background: "var(--canvas)" }}>
      <Header />
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-6 grid lg:grid-cols-12 gap-6">
        {/* LEFT: Group policy + dish picker */}
        <section className="lg:col-span-7 space-y-5">
          <div className="tg-card rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-bold px-2 py-0.5 rounded-full" style={{ background: group.status === "OPEN" ? "var(--live-soft)" : "var(--accent-soft)", color: group.status === "OPEN" ? "var(--live)" : "var(--accent-strong)" }}>
                    {group.status}
                  </span>
                  <span className="text-xs" style={{ color: "var(--muted)" }}>
                    {group.member_count} {group.member_count === 1 ? "member" : "members"} · {group.is_host ? "Host" : "Guest"}
                  </span>
                </div>
                <h1 className="text-2xl font-bold tracking-tight mt-1.5">
                  {group.restaurant?.name ?? "Pick a restaurant together"}
                </h1>
              </div>
              <button type="button" disabled={busy} onClick={() => void refreshGroup()} className="tg-btn-ghost px-3 py-1.5 rounded-xl text-xs font-semibold">
                Refresh
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
              <div className="rounded-xl p-2.5" style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}>
                <div style={{ color: "var(--subtle)" }}>Merged diet</div>
                <div className="font-semibold capitalize mt-0.5">{group.diet_policy}</div>
              </div>
              <div className="rounded-xl p-2.5 col-span-1 sm:col-span-2" style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}>
                <div style={{ color: "var(--subtle)" }}>Merged excluded allergens</div>
                <div className="font-semibold mt-0.5">
                  {group.merged_allergens.length > 0 ? group.merged_allergens.join(", ") : "None"}
                </div>
              </div>
            </div>

            {group.is_host && group.status !== "CLOSED" && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button type="button" disabled={busy} onClick={() => void rotateInviteLink()} className="tg-btn-ghost px-3 py-1.5 rounded-xl text-xs font-semibold" style={{ color: "var(--accent-strong)" }}>
                  Generate & copy invite link
                </button>
                {inviteLink && (
                  <input readOnly value={inviteLink} className="tg-input flex-1 min-w-[200px] px-3 py-1.5 rounded-xl text-xs font-mono" />
                )}
              </div>
            )}
          </div>

          {(error || notice) && (
            <div>
              {error && (
                <div className="text-xs px-3.5 py-2.5 rounded-xl" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>
                  {error}
                </div>
              )}
              {notice && !error && (
                <div className="text-xs px-3.5 py-2.5 rounded-xl" style={{ background: "var(--live-soft)", color: "var(--live)" }}>
                  {notice}
                </div>
              )}
            </div>
          )}

          {placedOrder && (
            <div className="tg-card rounded-2xl p-5 space-y-1.5" style={{ borderColor: "var(--live)", background: "var(--live-soft)" }}>
              <div className="text-sm font-bold" style={{ color: "var(--live)" }}>
                Group order placed!
              </div>
              <p className="text-xs" style={{ color: "var(--text)" }}>
                {placedOrder.restaurant_name} · {formatInr(placedOrder.total)} · ETA {formatEta(placedOrder.eta_mins)} · Order ID{" "}
                <code className="font-mono">{placedOrder.id.slice(0, 8)}…</code>
              </p>
              <a href="/" className="inline-block text-xs font-semibold underline mt-1" style={{ color: "var(--accent-strong)" }}>
                Track in My orders →
              </a>
            </div>
          )}

          {/* Add safe dishes */}
          {group.can_edit && (
            <div className="tg-card rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-bold">
                  {group.restaurant ? `Add from ${group.restaurant.name}` : "Add safe dishes"}
                </div>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void loadDishes(group, searchQuery);
                }}
                className="flex gap-2"
              >
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={group.restaurant ? "Filter menu…" : "Search safe restaurants or dishes…"}
                  className="tg-input flex-1 px-3 py-2 rounded-xl text-xs"
                />
                <button type="submit" disabled={loadingMenu} className="tg-btn-primary px-4 py-2 rounded-xl text-xs font-semibold">
                  Search
                </button>
              </form>

              {loadingMenu && (
                <div className="text-xs py-4 text-center" style={{ color: "var(--muted)" }}>
                  Loading safe options…
                </div>
              )}

              {!loadingMenu && menuDishes.length > 0 && (
                <div className="space-y-2">
                  {menuDishes.map((d) => (
                    <div key={d.dish_id} className="rounded-xl p-2.5 flex items-center justify-between gap-2" style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold truncate">{d.name}</div>
                        <div className="text-[11px]" style={{ color: "var(--muted)" }}>
                          {formatInr(d.unit_price)} · {d.veg_type}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy || !d.safe_for_user}
                        onClick={() => void mutateItem(d.dish_id, "add", 1)}
                        className="tg-btn-ghost px-3 py-1 rounded-lg text-xs font-semibold shrink-0 disabled:opacity-40"
                        style={{ color: "var(--accent-strong)" }}
                      >
                        {d.safe_for_user ? "+ Add" : "Blocked"}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {!loadingMenu && searchHits.length > 0 && (
                <div className="space-y-2.5">
                  {searchHits.map((r) => (
                    <div key={r.id} className="rounded-xl p-3 space-y-2" style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}>
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold">{r.name}</span>
                        <span style={{ color: "var(--muted)" }}>
                          {r.cuisine} · {r.rating}★ · {formatEta(r.eta_mins)}
                        </span>
                      </div>
                      <div className="space-y-1.5">
                        {r.dishes.slice(0, 3).map((d) => (
                          <div key={d.id} className="flex items-center justify-between gap-2 text-xs">
                            <span className="truncate">
                              {d.name} <span style={{ color: "var(--muted)" }}>· {formatInr(d.price)}</span>
                            </span>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void mutateItem(d.id, "add", 1)}
                              className="tg-btn-ghost px-2.5 py-1 rounded-lg font-semibold shrink-0"
                              style={{ color: "var(--accent-strong)" }}
                            >
                              + Add
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* RIGHT: Group items & host checkout */}
        <aside className="lg:col-span-5">
          <div className="tg-card rounded-2xl p-5 space-y-4 sticky top-6">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[10px] font-bold tracking-[0.12em]" style={{ color: "var(--subtle)" }}>
                  GROUP BASKET
                </div>
                <div className="text-base font-bold">{group.items.reduce((s, i) => s + i.quantity, 0)} items</div>
              </div>
              <div className="text-lg font-bold">{formatInr(group.total)}</div>
            </div>

            {group.items.length === 0 ? (
              <div className="text-xs py-6 text-center rounded-xl" style={{ background: "var(--canvas)", color: "var(--muted)", border: "1px dashed var(--line-strong)" }}>
                No items yet. Add safe dishes to start the order.
              </div>
            ) : (
              <div className="space-y-2">
                {group.items.map((item) => (
                  <div
                    key={`${item.dish_id}-${item.contributor_label}`}
                    className="rounded-xl p-3 flex items-center justify-between gap-2"
                    style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold truncate">{item.name}</div>
                      <div className="text-[11px]" style={{ color: item.conflict_reason ? "var(--danger)" : "var(--muted)" }}>
                        {item.contributor_label} · {formatInr(item.line_total)}
                        {item.conflict_reason ? ` · blocked (${item.conflict_reason})` : ""}
                      </div>
                    </div>
                    {item.mine && group.can_edit && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void mutateItem(
                              item.dish_id,
                              item.quantity <= 1 ? "remove" : "set_quantity",
                              item.quantity <= 1 ? undefined : item.quantity - 1,
                            )
                          }
                          className="tg-btn-ghost w-6 h-6 rounded-md text-xs font-semibold grid place-items-center"
                        >
                          −
                        </button>
                        <span className="text-xs w-5 text-center font-medium">{item.quantity}</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void mutateItem(item.dish_id, "set_quantity", item.quantity + 1)}
                          className="tg-btn-ghost w-6 h-6 rounded-md text-xs font-semibold grid place-items-center"
                        >
                          +
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {group.conflicts.length > 0 && (
              <div className="text-xs p-3 rounded-xl" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>
                Checkout is blocked until {group.conflicts.length} conflict(s) are resolved. Causing profiles are kept private.
              </div>
            )}

            {preview && (
              <div className="rounded-xl p-3.5 space-y-2 text-xs" style={{ background: "var(--accent-soft)", border: "1px solid var(--accent)" }}>
                <div className="font-bold flex justify-between" style={{ color: "var(--accent-strong)" }}>
                  <span>Group quote ready</span>
                  <span>{formatInr(preview.total)}</span>
                </div>
                <div style={{ color: "var(--muted)" }}>
                  Subtotal {formatInr(preview.fees.subtotal)} · Fees {formatInr(preview.fees.delivery_fee + preview.fees.platform_fee + preview.fees.tax)} · ETA {formatEta(preview.eta_mins)}
                </div>
                {preview.requires_high_value_ack && (
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" checked={highValueAck} onChange={(e) => setHighValueAck(e.target.checked)} className="mt-0.5" />
                    <span>Confirm exact total above ₹2,000 ({formatInr(preview.total)}).</span>
                  </label>
                )}
                <button
                  type="button"
                  disabled={busy || (preview.requires_high_value_ack && !highValueAck)}
                  onClick={() => void handlePlace()}
                  className="tg-btn-primary w-full py-2 rounded-xl text-xs font-semibold disabled:opacity-50"
                >
                  Approve & place {formatInr(preview.total)}
                </button>
              </div>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              {group.can_lock && (
                <button type="button" disabled={busy} onClick={() => void lockOrReopen("lock")} className="tg-btn-ghost flex-1 py-2 rounded-xl text-xs font-semibold">
                  Lock cart
                </button>
              )}
              {group.can_reopen && (
                <button type="button" disabled={busy} onClick={() => void lockOrReopen("reopen")} className="tg-btn-ghost flex-1 py-2 rounded-xl text-xs font-semibold">
                  Reopen
                </button>
              )}
              {group.can_preview && !preview && (
                <button type="button" disabled={busy || group.checkout_blocked} onClick={() => void handlePreview()} className="tg-btn-primary flex-1 py-2 rounded-xl text-xs font-semibold disabled:opacity-50">
                  Preview group order
                </button>
              )}
            </div>
          </div>
        </aside>
      </main>
    </div>
  );
}
