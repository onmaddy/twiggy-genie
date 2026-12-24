/**
 * Safari-safe POST helper.
 *
 * Safari occasionally rejects a POST fetch with a bare `TypeError` ("Load
 * failed") even though the request can safely be retried. Mutating endpoints
 * accept an `Idempotency-Key` header so retrying with the exact same key and
 * body never double-applies the mutation.
 */

export function createIdempotencyKey(scope = "tg"): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${scope}-${crypto.randomUUID()}`;
    }
  } catch {
    // Fall through to timestamp/random key.
  }
  return `${scope}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isSafariNetworkTypeError(err: unknown): boolean {
  if (typeof TypeError !== "undefined" && err instanceof TypeError) return true;
  return Boolean(
    err &&
      typeof err === "object" &&
      (err as { name?: unknown }).name === "TypeError"
  );
}

function abortError(): Error {
  try {
    return new DOMException("Aborted", "AbortError");
  } catch {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  }
}

function delay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Fetch with at most ONE bounded retry (250ms) when the browser rejects the
 * network request with a TypeError. HTTP error responses are never retried.
 */
export async function fetchWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: { retries?: number; delayMs?: number }
): Promise<Response> {
  const retries = Math.max(0, options?.retries ?? 1);
  const delayMs = options?.delayMs ?? 250;
  let attempt = 0;
  while (true) {
    try {
      return await fetch(input, init);
    } catch (err) {
      if (
        attempt < retries &&
        isSafariNetworkTypeError(err) &&
        !init?.signal?.aborted
      ) {
        attempt += 1;
        await delay(delayMs, init?.signal);
        if (init?.signal?.aborted) throw abortError();
        continue;
      }
      throw err;
    }
  }
}

/**
 * POST JSON with a client-generated `Idempotency-Key` header and one bounded
 * Safari TypeError retry (250ms). Reuses the exact same body/headers/key.
 */
export async function postWithIdempotency(
  url: string,
  payload: unknown,
  options?: {
    scope?: string;
    idempotencyKey?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    retries?: number;
    delayMs?: number;
  }
): Promise<{ res: Response; key: string }> {
  const key = options?.idempotencyKey ?? createIdempotencyKey(options?.scope ?? "tg");
  const body = JSON.stringify(payload);
  const res = await fetchWithRetry(
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": key,
        ...(options?.headers ?? {}),
      },
      body,
      signal: options?.signal,
    },
    { retries: options?.retries ?? 1, delayMs: options?.delayMs ?? 250 }
  );
  return { res, key };
}
