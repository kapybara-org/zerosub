import type { AccountView } from "./model";

type OrderCard = Pick<AccountView, "priority" | "label"> & Partial<Pick<AccountView, "auth">>;

/** Explicit positions always win, even when an account is temporarily disabled. */
export function inOrder<T extends OrderCard>(accounts: readonly T[]): T[] {
  return [...accounts].sort((a, b) =>
    (a.priority ?? 10) - (b.priority ?? 10) ||
    Number(a.auth === "api") - Number(b.auth === "api") ||
    a.label.localeCompare(b.label, "en", { numeric: true, sensitivity: "base" }),
  );
}

export type OrderEntry = { id: string; priority: number | null };

export function orderSnapshot(accounts: readonly Pick<AccountView, "id" | "priority">[]): OrderEntry[] {
  return accounts.map(({ id, priority }) => ({ id, priority: priority ?? null }));
}

/** Number enough cards to keep the whole move, leaving the remaining fallback pool untouched. */
export function movedOrder(before: OrderEntry[], from: number, to: number): OrderEntry[] {
  const next = before.slice();
  const [picked] = next.splice(from, 1);
  next.splice(to, 0, picked!);
  const count = Math.max(from + 1, to + 1, before.filter((entry) => entry.priority !== null).length);
  return next.map(({ id }, index) => ({ id, priority: index < count ? index + 1 : null }));
}
