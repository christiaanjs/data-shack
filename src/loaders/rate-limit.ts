const WAITS_SECONDS = [10, 30, 60, 120];

// fetch that waits out 429 Too Many Requests, honouring Retry-After up to a minute.
export async function fetchRetrying429(url: string, init: RequestInit): Promise<Response> {
  for (const wait of WAITS_SECONDS) {
    const res = await fetch(url, init);
    if (res.status !== 429) return res;
    const header = res.headers.get("Retry-After");
    const asked = header === null ? Number.NaN : Number(header);
    const seconds = Number.isFinite(asked) && asked >= 0 ? Math.min(asked, 60) : wait;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
  return fetch(url, init);
}

// How long the queue should wait before retrying a failed job. Retrying straight away uses up the
// attempts while the source is still rate limiting (429) or briefly down (5xx).
export function retryDelaySeconds(error: string, attempt: number): number | undefined {
  if (error.includes("429")) return 600;
  if (/: (HTTP )?5\d\d\b/.test(error)) return 120 * 2 ** (attempt - 1);
  return undefined;
}
