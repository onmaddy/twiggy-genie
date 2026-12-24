import type { LucideIcon } from "lucide-react";
import {
  ChefHat,
  Coffee,
  Cookie,
  CookingPot,
  Fish,
  Flame,
  IceCreamBowl,
  Leaf,
  Salad,
  Sandwich,
  Soup,
  Utensils,
  UtensilsCrossed,
  Wheat,
} from "lucide-react";

/**
 * UI-only dish media map.
 *
 * Every visual resolves to a local asset under /public/images/dishes/ and
 * carries a warm gradient + icon fallback. No external image hosts are used;
 * if a local file is ever missing, DishThumb renders the gradient/icon instead
 * of a broken image.
 */
export type DishMedia = {
  id: string;
  label: string;
  /** Local public path only — never an external URL. */
  src: string;
  gradient: string;
  Icon: LucideIcon;
};

type DishCategory = DishMedia & {
  match: RegExp;
};

const DISHES_DIR = "/images/dishes";

const CATEGORIES: DishCategory[] = [
  {
    id: "biryani",
    label: "Biryani",
    src: `${DISHES_DIR}/biryani.svg`,
    gradient: "linear-gradient(135deg, #FFF7ED 0%, #F9D7B7 55%, #E8A86F 100%)",
    Icon: CookingPot,
    match: /\bbiryani\b/i,
  },
  {
    id: "dosa",
    label: "Dosa",
    src: `${DISHES_DIR}/dosa.svg`,
    gradient: "linear-gradient(135deg, #FFF8EC 0%, #F7DDA8 55%, #E8B25E 100%)",
    Icon: Utensils,
    match: /\b(dosa|dosai|uttapam|pesarattu)\b/i,
  },
  {
    id: "idli",
    label: "Idli",
    src: `${DISHES_DIR}/idli.svg`,
    gradient: "linear-gradient(135deg, #F8FFF9 0%, #D8F0DC 55%, #A8D8B4 100%)",
    Icon: Soup,
    match: /\b(idli|idly|sambar)\b/i,
  },
  {
    id: "upma",
    label: "Rava Upma",
    src: `${DISHES_DIR}/upma.svg`,
    gradient: "linear-gradient(135deg, #FFFCEB 0%, #F8E5A3 55%, #E4BE62 100%)",
    Icon: Wheat,
    match: /\b(upma|pongal|poha)\b/i,
  },
  {
    id: "lemon-rice",
    label: "Lemon Rice",
    src: `${DISHES_DIR}/lemon-rice.svg`,
    gradient: "linear-gradient(135deg, #FFFDE8 0%, #F4E68B 55%, #D9BC42 100%)",
    Icon: Leaf,
    match: /\b(lemon rice|chitranna|curd rice)\b/i,
  },
  {
    id: "chaat",
    label: "Street Chaat",
    src: `${DISHES_DIR}/chaat.svg`,
    gradient: "linear-gradient(135deg, #FFF4E8 0%, #F8D2A6 55%, #E79A5C 100%)",
    Icon: UtensilsCrossed,
    match: /\b(chaat|bhel(?:\s+puri)?|dabeli|vada\s+pav|sprouts)\b/i,
  },
  {
    id: "pav-bhaji",
    label: "Pav Bhaji",
    src: `${DISHES_DIR}/pav-bhaji.svg`,
    gradient: "linear-gradient(135deg, #FFF3E4 0%, #F5C894 55%, #DE8E4A 100%)",
    Icon: Sandwich,
    match: /\bpav\s*bhaji\b/i,
  },
  {
    id: "pani-puri",
    label: "Pani Puri",
    src: `${DISHES_DIR}/pani-puri.svg`,
    gradient: "linear-gradient(135deg, #F4FBF3 0%, #CFE6C8 55%, #9EC79B 100%)",
    Icon: Cookie,
    match: /\b(pani\s*puri|gol\s*gappa|golgappa|sev\s*puri)\b/i,
  },
  {
    id: "salad",
    label: "Salad Bowl",
    src: `${DISHES_DIR}/salad.svg`,
    gradient: "linear-gradient(135deg, #F6FBF2 0%, #D5E9C2 55%, #ACCD92 100%)",
    Icon: Salad,
    match: /\b(salad|quinoa)\b/i,
  },
  {
    id: "thali",
    label: "Veg Thali",
    src: `${DISHES_DIR}/thali.svg`,
    gradient: "linear-gradient(135deg, #FFF8E8 0%, #F5D9A6 55%, #DFA95D 100%)",
    Icon: UtensilsCrossed,
    match: /\bthali\b/i,
  },
  {
    id: "paneer",
    label: "Paneer",
    src: `${DISHES_DIR}/paneer.svg`,
    gradient: "linear-gradient(135deg, #FFF4EE 0%, #F8CDB4 55%, #E3946B 100%)",
    Icon: ChefHat,
    match: /\bpaneer\b/i,
  },
  {
    id: "seafood",
    label: "Seafood",
    src: `${DISHES_DIR}/seafood.svg`,
    gradient: "linear-gradient(135deg, #EEF9FB 0%, #C4E2E5 55%, #8ABBC1 100%)",
    Icon: Fish,
    match: /\b(crab|prawn|fish|seafood|lobster|shrimp)\b/i,
  },
  {
    id: "dessert",
    label: "Dessert",
    src: `${DISHES_DIR}/dessert.svg`,
    gradient: "linear-gradient(135deg, #FFF6F0 0%, #F6D6C2 55%, #DDA98C 100%)",
    Icon: IceCreamBowl,
    match: /\b(gulab\s+jamun|rasmalai|custard|brownie|chikki|dessert|sweet|halwa|kulfi)\b/i,
  },
  {
    id: "paratha",
    label: "Paratha & Chole",
    src: `${DISHES_DIR}/paratha.svg`,
    gradient: "linear-gradient(135deg, #FFF8E9 0%, #F2DBAF 55%, #D8B370 100%)",
    Icon: Flame,
    match: /\b(paratha|bhature|chole)\b/i,
  },
  {
    id: "kathi-roll",
    label: "Kathi Roll",
    src: `${DISHES_DIR}/kathi-roll.svg`,
    gradient: "linear-gradient(135deg, #FFF4E8 0%, #F0C9A4 55%, #D4945D 100%)",
    Icon: Sandwich,
    match: /\b(kathi\s+roll|roll|wrap)\b/i,
  },
  {
    id: "rice",
    label: "Rice",
    src: `${DISHES_DIR}/rice.svg`,
    gradient: "linear-gradient(135deg, #FCFBF2 0%, #EDE4C2 55%, #CFBE8C 100%)",
    Icon: Utensils,
    match: /\b(fried\s+rice|jeera\s+rice|rice|khichdi|pulao)\b/i,
  },
  {
    id: "noodles",
    label: "Noodles",
    src: `${DISHES_DIR}/noodles.svg`,
    gradient: "linear-gradient(135deg, #FFF6EA 0%, #F1D2A7 55%, #D7A465 100%)",
    Icon: UtensilsCrossed,
    match: /\b(noodles|manchurian|hakka)\b/i,
  },
  {
    id: "bowl",
    label: "Bowl",
    src: `${DISHES_DIR}/bowl.svg`,
    gradient: "linear-gradient(135deg, #F7FBF1 0%, #D8E8C0 55%, #B2C88C 100%)",
    Icon: Soup,
    match: /\b(bowl|grilled\s+chicken)\b/i,
  },
  {
    id: "curry",
    label: "Curry",
    src: `${DISHES_DIR}/curry.svg`,
    gradient: "linear-gradient(135deg, #FFF4EA 0%, #F5C9A3 55%, #DF8D55 100%)",
    Icon: CookingPot,
    match: /\b(curry|masala|butter\s+chicken|dal|rogan\s+josh|chettinad|kadai|chilli|kung\s+pao|gravy)\b/i,
  },
];

const DEFAULT_MEDIA: DishMedia = {
  id: "default",
  label: "Dish",
  src: `${DISHES_DIR}/default.svg`,
  gradient: "linear-gradient(135deg, #FFF7EE 0%, #F3D8BE 55%, #D8A67C 100%)",
  Icon: Coffee,
};

/** Local asset manifest (used by build checks to report missing files). */
export const DISH_MEDIA_ASSETS: string[] = Array.from(
  new Set([...CATEGORIES.map((c) => c.src), DEFAULT_MEDIA.src])
);

/** Normalize parenthetical variants ((Special), (Combo), (Large)) + punctuation. */
export function normalizeDishName(name: string): string {
  return String(name ?? "")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Map a verified dish name to its normalized UI category + local asset. */
export function getDishMedia(name: string): DishMedia {
  const normalized = normalizeDishName(name);
  if (!normalized) return DEFAULT_MEDIA;
  for (const category of CATEGORIES) {
    if (category.match.test(normalized)) {
      const { match: _match, ...media } = category;
      return media;
    }
  }
  return DEFAULT_MEDIA;
}

export function formatAllergenLabel(value: string): string {
  return String(value ?? "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
