import type { Ledger, LedgerRow } from "../ledger";

/**
 * Minimal Apollo REST client. ONE API key (APOLLO_API_KEY), no rotation, no account switching, no parallel calls.
 * Rate limits (per Apollo's docs): limits are per team and per endpoint; responses carry x-minute-requests-left,
 * x-hourly-requests-left, x-24-hour-requests-left, and a 429 carries retry-after (seconds until the window resets).
 * We obey them: slow down when a window is nearly used up, wait out a short retry-after, and STOP the run when the
 * wait would be long (an hourly or daily limit). A 401/403 is "the API is refused": the run stops and the CSV export path is used.
 */
export type CallResult<T> =
  | { ok: true; json: T; status: number; credits: number }
  | { ok: false; kind: "budget" | "refused" | "rate_limit" | "http" | "network"; status: number | null; message: string };

export type ClientOptions = {
  apiKey: string;
  ledger: Ledger;
  baseUrl?: string;
  minIntervalMs?: number; // gap between calls; default 1200 ms (50/min, inside even the free plan's search limit)
  maxWaitSec?: number; // the longest retry-after we are willing to wait; longer means stop
  maxRetries?: number; // after a 429, how many times the same call may be retried (each only after the stated wait)
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ApolloClient {
  readonly requests = { total: 0, rateLimited: 0 };
  private nextAt = 0;
  private last: Record<string, number> = {};
  private o: Required<Omit<ClientOptions, "apiKey" | "ledger" | "log">> & { log: (m: string) => void };
  private apiKey: string;
  private ledger: Ledger;

  constructor(opts: ClientOptions) {
    if (!opts.apiKey) throw new Error("APOLLO_API_KEY is not set");
    this.apiKey = opts.apiKey;
    this.ledger = opts.ledger;
    this.o = {
      baseUrl: (opts.baseUrl ?? "https://api.apollo.io/api/v1").replace(/\/$/, ""),
      minIntervalMs: opts.minIntervalMs ?? 1200,
      maxWaitSec: opts.maxWaitSec ?? 90,
      maxRetries: opts.maxRetries ?? 2,
      fetchImpl: opts.fetchImpl ?? fetch,
      sleep: opts.sleep ?? defaultSleep,
      log: opts.log ?? (() => {}),
    };
  }

  private readHeaders(h: Headers) {
    for (const k of ["x-minute-requests-left", "x-hourly-requests-left", "x-24-hour-requests-left"]) {
      const v = h.get(k);
      if (v !== null && v !== "" && Number.isFinite(Number(v))) this.last[k] = Number(v);
      else delete this.last[k];
    }
  }

  /** Before each call: obey what the previous response said about the windows. */
  private async pace(): Promise<{ stop: string } | null> {
    if (this.last["x-hourly-requests-left"] === 0) return { stop: "the hourly request limit is used up" };
    if (this.last["x-24-hour-requests-left"] === 0) return { stop: "the daily request limit is used up" };
    const wait = Math.max(0, this.nextAt - Date.now());
    if (wait) await this.o.sleep(wait);
    if (this.last["x-minute-requests-left"] === 0) {
      this.o.log("minute window used up; waiting 60s");
      await this.o.sleep(60_000);
      delete this.last["x-minute-requests-left"];
    }
    return null;
  }

  /**
   * One logical call. `maxCredits` is the most it can cost: the call is refused locally if the budget cannot cover it.
   * `creditsFor` turns the response into the credits to record (Apollo's documented rules).
   */
  async call<T>(a: { method: "GET" | "POST"; endpoint: string; businessId: number | null; maxCredits: number; body?: unknown; query?: Record<string, string>; creditsFor: (json: T) => number; refFor?: (json: T) => string | null; matched?: (json: T) => boolean }): Promise<CallResult<T>> {
    if (!(await this.ledger.canSpend(a.maxCredits))) return { ok: false, kind: "budget", status: null, message: `budget reached (${await this.ledger.spent()} of ${this.ledger.budget} credits used)` };
    const row = (r: Partial<LedgerRow> & Pick<LedgerRow, "outcome">): LedgerRow => ({ businessId: a.businessId, endpoint: a.endpoint, creditsUsed: 0, httpStatus: null, ...r });

    for (let attempt = 0; ; attempt++) {
      const p = await this.pace();
      if (p) return { ok: false, kind: "rate_limit", status: 429, message: p.stop };
      const url = `${this.o.baseUrl}/${a.endpoint}${a.query ? `?${new URLSearchParams(a.query)}` : ""}`;
      let res: Response;
      this.nextAt = Date.now() + this.o.minIntervalMs;
      try {
        this.requests.total++;
        res = await this.o.fetchImpl(url, {
          method: a.method,
          headers: { "x-api-key": this.apiKey, accept: "application/json", "cache-control": "no-cache", ...(a.body ? { "content-type": "application/json" } : {}) },
          body: a.body ? JSON.stringify(a.body) : undefined,
        });
      } catch (e) {
        await this.ledger.record(row({ outcome: "error" }));
        return { ok: false, kind: "network", status: null, message: e instanceof Error ? e.message : String(e) };
      }
      this.readHeaders(res.headers);

      if (res.status === 429) {
        this.requests.rateLimited++;
        await res.body?.cancel();
        await this.ledger.record(row({ outcome: "rate_limited", httpStatus: 429 }));
        const ra = Number(res.headers.get("retry-after"));
        const waitSec = Number.isFinite(ra) && ra > 0 ? ra : 60; // platform overload carries no header: the docs say wait 60s
        if (waitSec > this.o.maxWaitSec) return { ok: false, kind: "rate_limit", status: 429, message: `rate limited; Apollo says retry in ${waitSec}s, which is longer than we wait. Stopping.` };
        if (attempt >= this.o.maxRetries) return { ok: false, kind: "rate_limit", status: 429, message: `still rate limited after ${attempt + 1} tries. Stopping.` };
        this.o.log(`429: waiting ${waitSec}s as Apollo says`);
        await this.o.sleep(waitSec * 1000);
        if (!(await this.ledger.canSpend(a.maxCredits))) return { ok: false, kind: "budget", status: null, message: "budget reached" };
        continue; // the same call, once, after the stated wait
      }
      if (res.status === 401 || res.status === 403) {
        const text = (await res.text()).slice(0, 300);
        await this.ledger.record(row({ outcome: "refused", httpStatus: res.status }));
        return { ok: false, kind: "refused", status: res.status, message: `Apollo refused the request (${res.status}): ${text}` };
      }
      if (res.status >= 500) {
        await res.body?.cancel();
        await this.ledger.record(row({ outcome: "error", httpStatus: res.status }));
        if (attempt >= 1) return { ok: false, kind: "http", status: res.status, message: `Apollo server error ${res.status}` };
        await this.o.sleep(5000 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        const text = (await res.text()).slice(0, 300);
        await this.ledger.record(row({ outcome: "error", httpStatus: res.status }));
        return { ok: false, kind: "http", status: res.status, message: `HTTP ${res.status}: ${text}` };
      }
      let json: T;
      try { json = (await res.json()) as T; } catch {
        await this.ledger.record(row({ outcome: "error", httpStatus: res.status }));
        return { ok: false, kind: "http", status: res.status, message: "response was not JSON" };
      }
      const credits = a.creditsFor(json);
      await this.ledger.record(row({ outcome: (a.matched ? a.matched(json) : true) ? "ok" : "no_match", httpStatus: res.status, creditsUsed: credits, ref: a.refFor?.(json) ?? null }));
      return { ok: true, json, status: res.status, credits };
    }
  }
}
