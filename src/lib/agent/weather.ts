/**
 * IST time-of-day + live weather context (Open-Meteo, no API key).
 * - Open-Meteo forecast API, CC BY 4.0: https://open-meteo.com/
 * - Uncached fetch capped at 700ms; in-memory cache (~15 min per city) is instant.
 * - Clean fallback to IST time only.
 */

type WeatherSnapshot = {
  bucket: "Breakfast" | "Lunch" | "Chai-time" | "Dinner" | "Late-night";
  istLabel: string;
  tempC?: number;
  precipitationMm?: number;
  weatherCode?: number;
  summary?: string;
  source: "open-meteo+ist" | "ist-only";
};

const CACHE_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 700;
const cache = new Map<string, { at: number; value: WeatherSnapshot }>();

function istParts(now = new Date()): { hour: number; minute: number; label: string } {
  const fmt = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short",
  });
  const parts = fmt.formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const label = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(now);
  return { hour: hour === 24 ? 0 : hour, minute, label };
}

export function timeBucket(hour: number): WeatherSnapshot["bucket"] {
  if (hour >= 5 && hour < 11) return "Breakfast";
  if (hour >= 11 && hour < 16) return "Lunch";
  if (hour >= 16 && hour < 18) return "Chai-time";
  if (hour >= 18 && hour < 23) return "Dinner";
  return "Late-night";
}

function describeWeather(code?: number, precipMm?: number, tempC?: number): string {
  const rainy = (precipMm ?? 0) >= 0.5 || (code ?? 0) >= 51;
  const hot = (tempC ?? 0) >= 32;
  const pleasant = (tempC ?? 99) <= 26 && (tempC ?? 0) >= 18;
  if (rainy) return "rainy/wet";
  if (hot) return "hot";
  if (pleasant) return "pleasant";
  if ((tempC ?? 99) <= 17) return "cool";
  return "mild";
}

export async function getWeatherTimeContext(lat: number, lng: number, city: string): Promise<string> {
  const { hour, label } = istParts();
  const bucket = timeBucket(hour);
  const key = `${city.toLowerCase()}|${lat.toFixed(2)}|${lng.toFixed(2)}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return formatBlock(cached.value, city);
  }

  const base: WeatherSnapshot = { bucket, istLabel: label, source: "ist-only" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(lat))}&longitude=${encodeURIComponent(String(lng))}&current=temperature_2m,precipitation,weather_code&timezone=Asia%2FKolkata`;
    const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!res.ok) throw new Error(`weather ${res.status}`);
    const data = (await res.json()) as any;
    const current = data?.current ?? {};
    const snap: WeatherSnapshot = {
      bucket,
      istLabel: label,
      tempC: typeof current.temperature_2m === "number" ? current.temperature_2m : undefined,
      precipitationMm: typeof current.precipitation === "number" ? current.precipitation : undefined,
      weatherCode: typeof current.weather_code === "number" ? current.weather_code : undefined,
      source: "open-meteo+ist",
    };
    snap.summary = describeWeather(snap.weatherCode, snap.precipitationMm, snap.tempC);
    cache.set(key, { at: Date.now(), value: snap });
    return formatBlock(snap, city);
  } catch {
    cache.set(key, { at: Date.now(), value: base });
    return formatBlock(base, city);
  } finally {
    clearTimeout(timer);
  }
}

function formatBlock(s: WeatherSnapshot, city: string): string {
  const lines = [
    "[CONTEXT_WEATHER_TIME]",
    `city: ${city}`,
    `ist_time: ${s.istLabel}`,
    `time_bucket: ${s.bucket}`,
  ];
  if (s.source === "open-meteo+ist") {
    if (s.tempC != null) lines.push(`temperature_c: ${s.tempC}`);
    if (s.precipitationMm != null) lines.push(`precipitation_mm: ${s.precipitationMm}`);
    if (s.weatherCode != null) lines.push(`weather_code: ${s.weatherCode}`);
    if (s.summary) lines.push(`weather_summary: ${s.summary}`);
    lines.push("source: Open-Meteo current forecast (CC BY 4.0) + IST clock");
  } else {
    lines.push("weather: unavailable (fallback to IST time only)");
    lines.push("source: IST clock only");
  }
  lines.push("hint: Use this for grounded suggestions (e.g., hot/rainy -> light/spicy-warm comfort as appropriate; breakfast/lunch/chai-time/dinner/late-night). Never invent weather facts beyond this block.");
  lines.push("[/CONTEXT_WEATHER_TIME]");
  return lines.join("\n");
}
