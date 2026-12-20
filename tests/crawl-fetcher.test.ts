import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PoliteFetcher } from "@/pipeline/crawl/fetcher";

type Hit = { path: string; ua: string | undefined; at: number };
let server: http.Server;
let base: string;
const hits: Hit[] = [];
let flaky = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push({ path: req.url ?? "", ua: req.headers["user-agent"], at: Date.now() });
    const p = req.url ?? "";
    if (p === "/robots.txt") {
      res.setHeader("content-type", "text/plain");
      return res.end("User-agent: *\nDisallow: /private\nCrawl-delay: 0\n\nUser-agent: BadBot\nDisallow: /\n");
    }
    if (p === "/ok") { res.setHeader("content-type", "text/html; charset=utf-8"); return res.end("<html><body>hello</body></html>"); }
    if (p === "/private/secret") { res.setHeader("content-type", "text/html"); return res.end("secret"); }
    if (p === "/redir") { res.statusCode = 301; res.setHeader("location", "/ok"); return res.end(); }
    if (p === "/loop") { res.statusCode = 302; res.setHeader("location", "/loop"); return res.end(); }
    if (p === "/flaky") {
      flaky++;
      if (flaky < 3) { res.statusCode = 503; res.setHeader("retry-after", "0"); return res.end("busy"); }
      res.setHeader("content-type", "text/html"); return res.end("<html>finally</html>");
    }
    if (p === "/down") { res.statusCode = 503; return res.end("down"); }
    if (p === "/pdf") { res.setHeader("content-type", "application/pdf"); return res.end("%PDF"); }
    if (p === "/big") { res.setHeader("content-type", "text/html"); return res.end("x".repeat(300_000)); }
    if (p === "/gone") { res.statusCode = 404; return res.end("nope"); }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const fast = (o = {}) => new PoliteFetcher({ minDelayMs: 0, backoffBaseMs: 1, timeoutMs: 3000, ...o });

describe("PoliteFetcher", () => {
  it("identifies itself with a User-Agent", async () => {
    hits.length = 0;
    await fast().get(`${base}/ok`);
    const page = hits.find((h) => h.path === "/ok")!;
    expect(page.ua).toMatch(/^MedSpaDirectoryBot\/\d/);
    expect(hits.find((h) => h.path === "/robots.txt")?.ua).toMatch(/MedSpaDirectoryBot/);
  });

  it("fetches robots.txt first, once per origin, and honours Disallow without touching the page", async () => {
    hits.length = 0;
    const f = fast();
    const r = await f.get(`${base}/private/secret`);
    expect(r).toMatchObject({ ok: false, error: "robots" });
    expect(hits.map((h) => h.path)).toEqual(["/robots.txt"]); // the page itself was never requested
    await f.get(`${base}/ok`);
    await f.get(`${base}/ok`);
    expect(hits.filter((h) => h.path === "/robots.txt")).toHaveLength(1);
    expect(f.stats.robotsBlocked).toBe(1);
  });

  it("honours a Disallow: / aimed at this bot's own name", async () => {
    const f = fast({ userAgent: "BadBot/1.0" });
    expect((await f.get(`${base}/ok`)).error).toBe("robots");
  });

  it("rate-limits per host: requests are spaced by the delay", async () => {
    hits.length = 0;
    const f = new PoliteFetcher({ minDelayMs: 150, timeoutMs: 3000 });
    await Promise.all([f.get(`${base}/ok`), f.get(`${base}/ok`), f.get(`${base}/ok`)]);
    const times = hits.map((h) => h.at);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(135);
  });

  it("backs off and retries on 503, then succeeds", async () => {
    flaky = 0;
    const f = fast();
    const r = await f.get(`${base}/flaky`);
    expect(r.ok).toBe(true);
    expect(f.stats.retries).toBe(2);
  });

  it("stops hammering a host that keeps failing", async () => {
    const f = fast({ maxRetries: 1, hostFailureLimit: 3 });
    const a = await f.get(`${base}/down`);
    expect(a).toMatchObject({ ok: false, error: "http", status: 503 });
    const b = await f.get(`${base}/down`);
    const c = await f.get(`${base}/ok`);
    expect([b.error, c.error]).toContain("host_failing");
  });

  it("follows redirects, caps loops, rejects non-HTML and oversized bodies", async () => {
    const f = fast();
    expect((await f.get(`${base}/redir`)).url).toBe(`${base}/ok`);
    expect((await f.get(`${base}/loop`)).error).toBe("redirect");
    expect((await f.get(`${base}/pdf`)).error).toBe("not_html");
    const big = await fast({ maxBytes: 1000 }).get(`${base}/big`);
    expect(big).toMatchObject({ ok: true, truncated: true });
    expect(big.html!.length).toBeLessThanOrEqual(1000);
    expect(await fast().get(`${base}/gone`)).toMatchObject({ ok: false, status: 404, error: "http" });
  });

  it("classifies connection failures", async () => {
    // a port that was just open and is now closed (low ports like :1 are on fetch's blocked list)
    const tmp = http.createServer();
    await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", r));
    const closedPort = (tmp.address() as AddressInfo).port;
    await new Promise<void>((r) => tmp.close(() => r()));
    expect((await fast().get(`http://127.0.0.1:${closedPort}/`)).error).toBe("refused");
    expect((await fast().get("http://does-not-exist.invalid/")).error).toBe("dns");
  });

  it("never fetches social/search hosts, whatever the website field says", async () => {
    const f = fast();
    for (const u of ["https://www.facebook.com/glow", "https://instagram.com/glow", "https://www.google.com/maps/x", "https://g.page/glow", "https://x.com/glow"]) {
      expect((await f.get(u)).error).toBe("blocked_host");
    }
    expect(f.stats.requests).toBe(0);
  });
});
