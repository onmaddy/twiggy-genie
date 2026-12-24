/**
 * Small in-memory idempotency cache for mutating API routes.
 * Keyed by scope + client `Idempotency-Key`, short TTL (60s), single instance.
 * This protects Safari network retries from double-applying mutations.
 */

type CacheEntry = {
  value: unknown;
  expiresAt: number;
};

const TTL_MS = 60_000;
const MAX_ENTRIES = 2_000;

type Store = {
  values: Map<string, CacheEntry>;
  inflight: Map<string, Promise<unknown>>;
};

const globalStore = globalThis as unknown as { __tgIdempotencyStore?: Store };
const store: Store =
  globalStore.__tgIdempotencyStore ??
  (globalStore.__tgIdempotencyStore = { values: new Map(), inflight: new Map() });

export function getIdempotencyKey(req: Request): string | null {
  const raw = req.headers.get("idempotency-key");
  if (!raw) return null;
  const key = raw.trim().slice(0, 160);
  return key || null;
}

function prune() {
  const now = Date.now();
  for (const [key, entry] of store.values) {
    if (entry.expiresAt <= now) store.values.delete(key);
  }
  while (store.values.size > MAX_ENTRIES) {
    const oldest = store.values.keys().next().value as string | undefined;
    if (!oldest) break;
    store.values.delete(oldest);
  }
}

export async function withIdempotency<T>(
  scope: string,
  key: string | null,
  fn: () => Promise<T>
): Promise<T> {
  if (!key) return fn();
  prune();
  const cacheKey = `${scope}:${key}`;
  const cached = store.values.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value as T;
  }
  const pending = store.inflight.get(cacheKey);
  if (pending) return pending as Promise<T>;

  const promise = (async () => {
    const value = await fn();
    store.values.set(cacheKey, { value, expiresAt: Date.now() + TTL_MS });
    prune();
    return value;
  })().finally(() => {
    store.inflight.delete(cacheKey);
  });
  store.inflight.set(cacheKey, promise as Promise<unknown>);
  return promise as Promise<T>;
}
