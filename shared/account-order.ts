import type { AccountView } from "./model";

type OrderCard = Pick<AccountView, "priority" | "label">;

/** Explicit positions always win, even when an account is temporarily disabled. */
export function inOrder<T extends OrderCard>(accounts: readonly T[]): T[] {
  return [...accounts].sort((a, b) =>
    (a.priority ?? 10) - (b.priority ?? 10) ||
    a.label.localeCompare(b.label, "en", { numeric: true, sensitivity: "base" }),
  );
}
