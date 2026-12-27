/**
 * Pure canonical menu grouping shared by the group-order server view, the
 * group-order client fallback, and meal-weight recommendation formatting.
 *
 * Dataset rows contain duplicate/variant rows for the same dish, e.g.
 * "Rogan Josh", "Rogan Josh (Regular)", "Rogan Josh (Large)". Group them into
 * one card per base dish with a clean size/variant selector, while keeping
 * every real dish id/price/dietary/allergen field untouched on the
 * representative row.
 */

export type MenuDishLike = {
  id: string;
  name: string;
  price: number;
};

export type MenuVariantOption<T extends MenuDishLike = MenuDishLike> = {
  /** Normalized variant key, e.g. "regular" | "large" | "combo" | "special". */
  key: string;
  /** Display label, e.g. "Regular" | "Large" | "Combo" | "Special". */
  variant: string;
  /** Real representative dish row (lowest price, then rating, then id). */
  dish: T;
  /** Every real dish id collapsed into this normalized (base, variant) option. */
  memberDishIds: string[];
  /** How many duplicate rows were collapsed into this option. */
  duplicateCount: number;
};

export type MenuBaseGroup<T extends MenuDishLike = MenuDishLike> = {
  /** Normalized base-dish key. */
  key: string;
  /** Display base dish name without trailing variant suffix. */
  name: string;
  /** Variant options ordered Regular -> Large -> Combo -> Special. */
  variants: MenuVariantOption<T>[];
  /** Every dish id across all variants in this base group. */
  memberDishIds: string[];
};

export type ParsedMenuDishName = {
  baseName: string;
  baseKey: string;
  variant: string;
  variantKey: string;
};

const KNOWN_VARIANT_TOKENS = new Set(["regular", "large", "combo", "special"]);
const VARIANT_ORDER: Record<string, number> = {
  regular: 0,
  large: 1,
  combo: 2,
  special: 3,
};

export function normalizeMenuKey(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse "Veg Thali (Coastal) (Special)" -> base "Veg Thali (Coastal)",
 * variant "Special". Only a trailing known variant/portion suffix is stripped
 * so descriptive parentheses like "(Coastal)" stay part of the base name.
 * Bare names and "(Regular)" normalize to the same "Regular" variant.
 */
export function parseMenuDishName(rawName: unknown): ParsedMenuDishName {
  const original =
    typeof rawName === "string"
      ? rawName.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
      : "";
  let baseName = original;
  let variant = "Regular";
  const trailing = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(baseName);
  if (trailing) {
    const token = trailing[2].trim();
    const tokenKey = normalizeMenuKey(token);
    if (KNOWN_VARIANT_TOKENS.has(tokenKey) && trailing[1].trim()) {
      baseName = trailing[1].trim();
      variant = token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
    }
  }
  if (!baseName) baseName = original;
  const baseKey = normalizeMenuKey(baseName);
  const variantKey = normalizeMenuKey(variant) || "regular";
  return { baseName, baseKey, variant, variantKey };
}

function compareRepresentativeDishes<T extends MenuDishLike>(a: T, b: T): number {
  const aPrice = Number(a.price);
  const bPrice = Number(b.price);
  if (Number.isFinite(aPrice) && Number.isFinite(bPrice) && aPrice !== bPrice) {
    return aPrice - bPrice;
  }
  const aRating = Number((a as unknown as { rating?: unknown }).rating ?? 0);
  const bRating = Number((b as unknown as { rating?: unknown }).rating ?? 0);
  if (Number.isFinite(aRating) && Number.isFinite(bRating) && aRating !== bRating) {
    return bRating - aRating;
  }
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Two-level grouping:
 *   1. Base dish group keyed by normalized base name (trailing variant suffix removed).
 *   2. Variant option keyed by normalized (base, variant), collapsing duplicate
 *      rows that share the same canonical size/variant into one real representative.
 */
export function buildMenuGroups<T extends MenuDishLike>(menu: T[]): MenuBaseGroup<T>[] {
  type VariantBucket<TDish extends MenuDishLike> = {
    key: string;
    variant: string;
    dishes: TDish[];
  };
  type BaseBucket<TDish extends MenuDishLike> = {
    key: string;
    name: string;
    variantMap: Map<string, VariantBucket<TDish>>;
  };

  const baseMap = new Map<string, BaseBucket<T>>();
  for (const item of Array.isArray(menu) ? menu : []) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    if (typeof item.name !== "string" || !item.name.trim()) continue;
    const parsed = parseMenuDishName(item.name);
    const baseKey = parsed.baseKey || normalizeMenuKey(item.id);
    let base = baseMap.get(baseKey);
    if (!base) {
      base = { key: baseKey, name: parsed.baseName, variantMap: new Map() };
      baseMap.set(baseKey, base);
    }
    let variant = base.variantMap.get(parsed.variantKey);
    if (!variant) {
      variant = { key: parsed.variantKey, variant: parsed.variant, dishes: [] };
      base.variantMap.set(parsed.variantKey, variant);
    }
    variant.dishes.push(item);
  }

  const groups: MenuBaseGroup<T>[] = [];
  for (const base of baseMap.values()) {
    const variants: MenuVariantOption<T>[] = Array.from(base.variantMap.values())
      .map((bucket) => {
        const sorted = bucket.dishes.slice().sort(compareRepresentativeDishes);
        const representative = sorted[0];
        return {
          key: bucket.key,
          variant: bucket.variant,
          dish: representative,
          memberDishIds: bucket.dishes.map((d) => d.id),
          duplicateCount: bucket.dishes.length,
        };
      })
      .sort((a, b) => {
        const orderA = VARIANT_ORDER[a.key] ?? 99;
        const orderB = VARIANT_ORDER[b.key] ?? 99;
        return orderA - orderB || a.variant.localeCompare(b.variant) || a.key.localeCompare(b.key);
      });
    groups.push({
      key: base.key,
      name: base.name,
      variants,
      memberDishIds: variants.flatMap((v) => v.memberDishIds),
    });
  }
  return groups;
}
