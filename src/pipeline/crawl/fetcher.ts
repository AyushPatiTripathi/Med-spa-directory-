import robotsParser from "robots-parser";

export const DEFAULT_USER_AGENT = () =>
  `MedSpaDirectoryBot/0.1 (internal directory research; respects robots.txt; contact: ${process.env.CRAWLER_CONTACT?.trim() || CONTACT_PLACEHOLDER})`;

/** Never fetched, whatever a business's website says. We only save social links found on business sites. */
const NEVER_FETCH = /(^|\.)(facebook|fb|instagram|google|googleusercontent|goo|g|youtube|tiktok|linkedin|x|twitter|yelp)\.(com|co|page|link|be)$/i;

/** Shown in the User-Agent until CRAWLER_CONTACT is set in .env (a contact URL or address for site owners). */
export const CONTACT_PLACEHOLDER = "CRAWLER_CONTACT-not-set";

export type FetchErrorKind =
  | "dns" | "refused" | "timeout" | "tls" | "robots" | "too_big" | "not_html" | "http" | "blocked_host" | "host_failing" | "redirect" | "other";

export type FetchResult = {
  ok: boolean;
  url: string; // final URL after redirects
  status: number | null;
  html: string | null;
  truncated?: boolean; // page was larger than the size cap; only its start was read
  error?: FetchErrorKind;
  detail?: string;
};

export type FetcherOptions = {
  userAgent?: string;
  minDelayMs?: number; // between requests to one host
  timeoutMs?: number;
  maxBytes?: number;
  maxRetries?: number; // on 429 / 5xx / timeouts
  backoffBaseMs?: number;
  maxRedirects?: number;
  hostFailureLimit?: number; // consecutive failures before a host is skipped for the rest of the run
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

type Robots = { parser: ReturnType<typeof robotsParser> | null; allowAll: boolean; denyAll: boolean; crawlDelayMs: number };

export class PoliteFetcher {
  readonly userAgent: string;
  private o: Required<Omit<FetcherOptions, "userAgent">>;
  private lastAt = new Map<string, number>(); // host -> time of last request start
  private chain = new Map<string, Promise<unknown>>(); // host -> serialised queue
  private delayFor = new Map<string, number>(); // host -> current delay (grows on errors)
  private robots = new Map<string, Promise<Robots>>(); // origin -> robots
  private failures = new Map<string, number>(); // host -> consecutive failures
  stats = { requests: 0, robotsBlocked: 0, retries: 0 };

  constructor(opts: FetcherOptions = {}) {
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT();
    this.o = {
      minDelayMs: opts.minDelayMs ?? 2000, timeoutMs: opts.timeoutMs ?? 15_000, maxBytes: opts.maxBytes ?? 1_500_000,
      maxRetries: opts.maxRetries ?? 2, backoffBaseMs: opts.backoffBaseMs ?? 3000, maxRedirects: opts.maxRedirects ?? 5,
      hostFailureLimit: opts.hostFailureLimit ?? 3, fetchImpl: opts.fetchImpl ?? fetch,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), now: opts.now ?? Date.now,
    };
  }

  /** Run `fn` as the next request to `host`: one at a time per host, spaced by that host's delay. */
  private async turn<T>(host: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chain.get(host) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const gap = this.delayFor.get(host) ?? this.o.minDelayMs;
      const wait = (this.lastAt.get(host) ?? -Infinity) + gap - this.o.now();
      if (wait > 0) await this.o.sleep(wait);
      this.lastAt.set(host, this.o.now());
      this.stats.requests++;
      return fn();
    });
    this.chain.set(host, run);
    return run;
  }

  private async rawGet(url: string): Promise<{ res: Response | null; error?: FetchErrorKind; detail?: string }> {
    try {
      const res = await this.o.fetchImpl(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(this.o.timeoutMs),
        headers: { "user-agent": this.userAgent, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "accept-language": "en-US,en;q=0.8" },
      });
      return { res };
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      const code = err.cause?.code ?? "";
      if (err.name === "TimeoutError" || err.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT") return { res: null, error: "timeout", detail: code || err.name };
      if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { res: null, error: "dns", detail: code };
      if (code === "ECONNREFUSED") return { res: null, error: "refused", detail: code };
      if (/CERT|TLS|SSL|ERR_TLS/i.test(code) || /certificate|tls|ssl/i.test(err.message + (err.cause as Error | undefined)?.message)) return { res: null, error: "tls", detail: code || "tls" };
      return { res: null, error: "other", detail: code || err.message.slice(0, 80) };
    }
  }

  private async getRobots(u: URL): Promise<Robots> {
    const origin = u.origin;
    let p = this.robots.get(origin);
    if (!p) {
      p = (async (): Promise<Robots> => {
        const url = `${origin}/robots.txt`;
        const r = await this.turn(u.hostname, () => this.rawGet(url));
        if (!r.res) return { parser: null, allowAll: true, denyAll: false, crawlDelayMs: 0 }; // unreachable host: the page fetch will fail on its own
        const status = r.res.status;
        if (status >= 500) return { parser: null, allowAll: false, denyAll: true, crawlDelayMs: 0 }; // RFC 9309: unavailable = assume disallowed
        if (status >= 300 && status < 400) {
          const loc = r.res.headers.get("location");
          if (loc) {
            const r2 = await this.turn(u.hostname, () => this.rawGet(new URL(loc, url).toString()));
            if (r2.res && r2.res.status === 200) return this.parse(url, await r2.res.text());
          }
          return { parser: null, allowAll: true, denyAll: false, crawlDelayMs: 0 };
        }
        if (status !== 200) return { parser: null, allowAll: true, denyAll: false, crawlDelayMs: 0 }; // 4xx: no robots file
        const body = await r.res.text();
        return this.parse(url, body.slice(0, 500_000));
      })();
      this.robots.set(origin, p);
    }
    return p;
  }

  private parse(url: string, body: string): Robots {
    const parser = robotsParser(url, body);
    const cd = parser.getCrawlDelay(this.userAgent) ?? parser.getCrawlDelay("MedSpaDirectoryBot") ?? parser.getCrawlDelay("*");
    return { parser, allowAll: false, denyAll: false, crawlDelayMs: Math.min((cd ?? 0) * 1000, 15_000) };
  }

  async allowed(url: string): Promise<boolean> {
    const u = new URL(url);
    const r = await this.getRobots(u);
    if (r.crawlDelayMs > (this.delayFor.get(u.hostname) ?? this.o.minDelayMs)) this.delayFor.set(u.hostname, r.crawlDelayMs);
    if (r.denyAll) return false;
    if (r.allowAll || !r.parser) return true;
    const a = r.parser.isAllowed(url, this.userAgent);
    return a === undefined ? true : a;
  }

  private fail(host: string) {
    const n = (this.failures.get(host) ?? 0) + 1;
    this.failures.set(host, n);
    this.delayFor.set(host, Math.min((this.delayFor.get(host) ?? this.o.minDelayMs) * 2, 30_000)); // slow down this host
  }

  /** GET one HTML page, politely. Never throws. */
  async get(startUrl: string): Promise<FetchResult> {
    let url = startUrl;
    for (let hop = 0; hop <= this.o.maxRedirects; hop++) {
      let u: URL;
      try { u = new URL(url); } catch { return { ok: false, url, status: null, html: null, error: "other", detail: "bad url" }; }
      if (!/^https?:$/.test(u.protocol)) return { ok: false, url, status: null, html: null, error: "other", detail: "not http(s)" };
      if (NEVER_FETCH.test(u.hostname)) return { ok: false, url, status: null, html: null, error: "blocked_host", detail: u.hostname };
      if ((this.failures.get(u.hostname) ?? 0) >= this.o.hostFailureLimit) return { ok: false, url, status: null, html: null, error: "host_failing" };
      if (!(await this.allowed(url))) { this.stats.robotsBlocked++; return { ok: false, url, status: null, html: null, error: "robots" }; }

      let last: { res: Response | null; error?: FetchErrorKind; detail?: string } = { res: null };
      for (let attempt = 0; attempt <= this.o.maxRetries; attempt++) {
        last = await this.turn(u.hostname, () => this.rawGet(url));
        const retryable = !last.res ? last.error === "timeout" : last.res.status === 429 || last.res.status >= 500;
        if (!retryable) break;
        this.fail(u.hostname);
        if ((this.failures.get(u.hostname) ?? 0) >= this.o.hostFailureLimit || attempt === this.o.maxRetries) break;
        this.stats.retries++;
        const ra = Number(last.res?.headers.get("retry-after"));
        await this.o.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : this.o.backoffBaseMs * 2 ** attempt);
      }
      const { res } = last;
      if (!res) { this.fail(u.hostname); return { ok: false, url, status: null, html: null, error: last.error ?? "other", detail: last.detail }; }

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return { ok: false, url, status: res.status, html: null, error: "redirect", detail: "no location" };
        url = new URL(loc, url).toString();
        continue;
      }
      if (res.status >= 400) {
        if (res.status >= 500 || res.status === 429) this.fail(u.hostname);
        return { ok: false, url, status: res.status, html: null, error: "http" };
      }
      const ct = res.headers.get("content-type") ?? "";
      if (ct && !/text\/html|application\/xhtml/i.test(ct)) { await res.body?.cancel(); return { ok: false, url, status: res.status, html: null, error: "not_html", detail: ct }; }
      const { html, truncated } = await this.readCapped(res);
      this.failures.set(u.hostname, 0);
      return { ok: true, url, status: res.status, html, ...(truncated ? { truncated: true } : {}) };
    }
    return { ok: false, url, status: null, html: null, error: "redirect", detail: "too many redirects" };
  }

  /** Reads at most maxBytes. A page larger than the cap is cut off, not rejected: the head and first content hold what we need. */
  private async readCapped(res: Response): Promise<{ html: string; truncated: boolean }> {
    const reader = res.body?.getReader();
    if (!reader) return { html: "", truncated: false };
    let truncated = false;
    const chunks: Uint8Array[] = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = this.o.maxBytes - n;
      if (value.byteLength > room) { chunks.push(value.subarray(0, room)); truncated = true; await reader.cancel(); break; }
      n += value.byteLength;
      chunks.push(value);
    }
    const charset = /charset=([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
    let dec: TextDecoder;
    try { dec = new TextDecoder(charset); } catch { dec = new TextDecoder("utf-8"); }
    return { html: dec.decode(Buffer.concat(chunks)), truncated };
  }
}
