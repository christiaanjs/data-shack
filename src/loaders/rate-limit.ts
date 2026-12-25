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
