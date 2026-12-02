/**
 * Retry helper for eventually-consistent assertions (service readiness, first
 * scrape, log ingestion, alert delivery). `attempt` returns a value to finish,
 * or `undefined` / throws to retry; the last reason is reported on timeout.
 */
export async function pollUntil<T>(
  label: string,
  attempt: () => Promise<T | undefined>,
  options: { readonly timeoutMs: number; readonly intervalMs?: number },
): Promise<T> {
  const intervalMs = options.intervalMs ?? 2000;
  const deadline = Date.now() + options.timeoutMs;
  let lastReason = 'no attempt completed';
  while (true) {
    try {
      const value = await attempt();
      if (value !== undefined) {
        return value;
      }
      lastReason = 'condition not met yet';
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`${label}: timed out after ${options.timeoutMs}ms (${lastReason})`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }
}

/** GET/POST JSON, throwing with the response body on a non-2xx status. */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init?.method ?? 'GET'} ${url} -> ${response.status}: ${text.slice(0, 300)}`);
  }
  return (text === '' ? undefined : JSON.parse(text)) as T;
}
