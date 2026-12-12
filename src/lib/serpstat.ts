/**
 * Minimal Serpstat API v4 client.
 *
 * The plan allows one request per second, so calls are queued and spaced out;
 * a "Too many requests" reply is retried rather than losing the week's data.
 * The token travels in the URL, so it is scrubbed from every error message.
 */

const ENDPOINT = "https://api.serpstat.com/v4/";
const MIN_GAP_MS = 1500;
const TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 4;
const RATE_LIMITED = -32429;

export interface SerpstatClient {
  /** Rows of one method; an empty array when Serpstat has no data. */
  rows(method: string, params: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
}

export interface SerpstatOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Reply {
  result?: { data?: unknown };
  error?: { code?: number; message?: string };
}

export function createSerpstat(token: string, opts: SerpstatOptions = {}): SerpstatClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const scrub = (text: string) => text.split(token).join("***");
  let queue: Promise<unknown> = Promise.resolve();
  let first = true;

  const request = async (method: string, params: Record<string, unknown>) => {
    for (let attempt = 1; ; attempt++) {
      if (!first) await sleep(MIN_GAP_MS * attempt);
      first = false;

      let reply: Reply;
      try {
        const res = await fetchImpl(`${ENDPOINT}?token=${encodeURIComponent(token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: 1, method, params }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        reply = (await res.json()) as Reply;
      } catch (e) {
        throw new Error(scrub(`Serpstat ${method}: ${e instanceof Error ? e.message : "request failed"}`));
      }

      if (!reply.error) {
        const data = reply.result?.data;
        return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      }
      const message = reply.error.message ?? "unknown error";
      if (/not found/i.test(message) && !/method/i.test(message)) return [];
      if (reply.error.code === RATE_LIMITED && attempt < MAX_ATTEMPTS) continue;
      throw new Error(scrub(`Serpstat ${method}: ${message}`));
    }
  };

  return {
    rows(method, params) {
      const run = queue.then(() => request(method, params));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
