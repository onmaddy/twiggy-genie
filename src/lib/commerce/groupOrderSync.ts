import type {
  GroupOrderLineItem,
  GroupOrderMenuItem,
  GroupOrderParticipant,
  GroupOrderView,
} from "@/lib/client-types";
import { buildMenuGroups } from "./menuGrouping";

/** Mirror of the server participant normalizer (whitespace/control cleanup). */
export function normalizeGroupOrderParticipantName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/**
 * Defensive, idempotent view normalizer shared by the server view builder and
 * the cross-device client poll/mutation responses:
 * - normalizes participant names and recomputes line totals
 * - dedupes by item id and by (participantName, dishId) so refresh/join polls
 *   can never render the same member share twice
 * - recomputes perPerson subtotals/counts, totalItems, grandTotal, and
 *   participantCount from the deduped items
 * - fills menuGroups from the flat menu when an older API payload omits it
 */
export function normalizeGroupOrderView<T extends GroupOrderView>(raw: T): T {
  const rawItems: GroupOrderLineItem[] = Array.isArray(raw?.items) ? raw.items : [];
  const seenIds = new Set<string>();
  const indexByShareKey = new Map<string, number>();
  const items: GroupOrderLineItem[] = [];

  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const dishId = typeof entry.dishId === "string" ? entry.dishId.trim() : "";
    if (!id || !dishId) continue;
    const participantName =
      normalizeGroupOrderParticipantName(entry.participantName) ||
      String(entry.participantName ?? "").trim();
    if (!participantName) continue;
    const quantityRaw = Number(entry.quantity);
    const quantity = Number.isFinite(quantityRaw) ? Math.trunc(quantityRaw) : 0;
    if (quantity <= 0) continue;
    const unitPriceRaw = Number(entry.unitPrice);
    const unitPrice = Number.isFinite(unitPriceRaw) ? unitPriceRaw : 0;
    const normalized: GroupOrderLineItem = {
      ...entry,
      id,
      participantName,
      dishId,
      quantity,
      unitPrice,
      lineTotal: quantity * unitPrice,
      name: typeof entry.name === "string" ? entry.name : "",
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
    };
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const shareKey = `${participantName}::${dishId}`;
    const existingIndex = indexByShareKey.get(shareKey);
    if (existingIndex !== undefined) {
      const existing = items[existingIndex];
      // The DB unique constraint allows one row per (groupOrder, participant,
      // dish). If a stale/duplicated payload ever carries two, keep a single
      // share (the larger quantity, deterministic tie-break by id) instead of
      // double-counting it.
      if (
        normalized.quantity > existing.quantity ||
        (normalized.quantity === existing.quantity &&
          normalized.id.localeCompare(existing.id) < 0)
      ) {
        items[existingIndex] = normalized;
      }
      continue;
    }
    indexByShareKey.set(shareKey, items.length);
    items.push(normalized);
  }

  const byParticipant = new Map<string, GroupOrderParticipant>();
  for (const item of items) {
    let participant = byParticipant.get(item.participantName);
    if (!participant) {
      participant = {
        participantName: item.participantName,
        itemCount: 0,
        subtotal: 0,
        items: [],
      };
      byParticipant.set(item.participantName, participant);
    }
    participant.items.push(item);
    participant.itemCount += item.quantity;
    participant.subtotal += item.lineTotal;
  }
  const perPerson = Array.from(byParticipant.values());
  const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);
  const grandTotal = items.reduce((sum, item) => sum + item.lineTotal, 0);

  const menu: GroupOrderMenuItem[] = Array.isArray(raw?.menu) ? raw.menu : [];
  const providedGroups = Array.isArray(raw?.menuGroups) ? raw.menuGroups : [];
  const menuGroups =
    providedGroups.length > 0
      ? providedGroups
      : menu.length > 0
      ? buildMenuGroups(menu)
      : [];

  return {
    ...raw,
    menu,
    menuGroups,
    items,
    perPerson,
    participantCount: perPerson.length,
    totalItems,
    grandTotal,
  };
}
