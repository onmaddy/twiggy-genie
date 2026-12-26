/**
 * UI-only delivery preferences and fee-indicator constants.
 * These values are never sent to the backend, never change cart/order totals,
 * and never enter LLM prompts; they are echoed only on the receipt summary.
 */
export type OrderUiPrefs = {
  /** Default OFF: "Send cutlery — Only if needed". */
  cutlery: boolean;
  /** No-contact delivery / leave at door. */
  noContact: boolean;
  /** UI tip preview amount in ₹ (0, 10, 20, or 30). */
  tip: number;
  /** Single-line delivery note, e.g. "Ring bell once". */
  note: string;
};

export const DEFAULT_ORDER_PREFS: OrderUiPrefs = {
  cutlery: false,
  noContact: false,
  tip: 0,
  note: "",
};

export const TIP_OPTIONS = [0, 10, 20, 30] as const;

/** UI-only free-delivery indicator threshold in ₹. */
export const FREE_DELIVERY_THRESHOLD = 499;

export function normalizeOrderPrefs(
  input: Partial<OrderUiPrefs> | null | undefined
): OrderUiPrefs {
  const tipRaw = Number(input?.tip);
  const tip = (TIP_OPTIONS as readonly number[]).includes(tipRaw) ? tipRaw : 0;
  return {
    cutlery: input?.cutlery === true,
    noContact: input?.noContact === true,
    tip,
    note: typeof input?.note === "string" ? input.note.slice(0, 80) : "",
  };
}

export function sameOrderPrefs(a: OrderUiPrefs, b: OrderUiPrefs): boolean {
  return (
    a.cutlery === b.cutlery &&
    a.noContact === b.noContact &&
    a.tip === b.tip &&
    a.note === b.note
  );
}
