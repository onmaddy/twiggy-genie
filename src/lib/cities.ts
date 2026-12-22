export const CITY_DEFAULTS: Record<string, { lat: number; lng: number }> = {
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  bangalore: { lat: 12.9716, lng: 77.5946 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  delhi: { lat: 28.5804, lng: 77.20297 },
  newdelhi: { lat: 28.5804, lng: 77.20297 },
  hyderabad: { lat: 17.33595, lng: 78.45687 },
  chennai: { lat: 13.00931, lng: 80.24648 },
  pune: { lat: 18.49226, lng: 73.90476 },
};

export const SUPPORTED_ALLERGENS = [
  "peanut",
  "dairy",
  "shellfish",
  "tree_nut",
  "gluten",
  "egg",
  "soy",
  "sesame",
] as const;

export const VALID_DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof VALID_DIETS)[number];

export function normalizeCityKey(city: string): string {
  return city
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "");
}

export function cityCoords(city: string): { lat: number; lng: number } {
  return CITY_DEFAULTS[normalizeCityKey(city)] ?? CITY_DEFAULTS.bengaluru;
}

export function canonicalCityName(city: string): string {
  const key = normalizeCityKey(city);
  const canonical: Record<string, string> = {
    bengaluru: "Bengaluru",
    bangalore: "Bengaluru",
    mumbai: "Mumbai",
    delhi: "Delhi",
    newdelhi: "Delhi",
    hyderabad: "Hyderabad",
    chennai: "Chennai",
    pune: "Pune",
  };
  return canonical[key] ?? city.trim();
}

export function normalizeAllergens(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const result: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return null;
    const value = raw.trim().toLowerCase();
    if (!value) continue;
    if (!(SUPPORTED_ALLERGENS as readonly string[]).includes(value)) return null;
    if (!result.includes(value)) result.push(value);
  }
  return result;
}
