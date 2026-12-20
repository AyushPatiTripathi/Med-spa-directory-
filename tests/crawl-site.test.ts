import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTACT_PLACEHOLDER, PoliteFetcher } from "@/pipeline/crawl/fetcher";
import { crawlSite } from "@/pipeline/crawl/site";

const PAGE = `<html><head><title>Glow Med Spa</title></head><body><h1>Glow Med Spa</h1>${"<p>Botox and dermal fillers in Austin, a relaxing professional experience.</p>".repeat(12)}</body></html>`;
let server: http.Server; let base: string; let uaSeen = "";
beforeAll(async () => {
  server = http.createServer((req, res) => {
    uaSeen = String(req.headers["user-agent"]);
    if (req.url === "/robots.txt") { res.statusCode = 404; return res.end(); }
    if (req.url === "/" || req.url === "/live/") { res.setHeader("content-type", "text/html"); return res.end(PAGE); }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
const f = (o = {}) => new PoliteFetcher({ minDelayMs: 0, backoffBaseMs: 1, timeoutMs: 3000, ...o });

describe("deep-link 404", () => {
  it("falls back to the site root before calling the site dead", async () => {
    const r = await crawlSite(f(), `${base}/booking/gift-card/abc`);
    expect(r.outcome).toBe("ok");
    expect(r.detail).toMatch(/deep link 404/);
    expect(r.pages[0]?.title).toBe("Glow Med Spa");
  });
  it("is dead only when the root is gone too", async () => {
    const dead = http.createServer((_q, res) => { res.statusCode = 404; res.end(); });
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const b = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    expect((await crawlSite(f(), `${b}/some/page`)).outcome).toBe("dead");
    await new Promise<void>((r) => dead.close(() => r()));
  });
});

describe("User-Agent contact", () => {
  it("carries a placeholder when CRAWLER_CONTACT is unset, and the real value when set", async () => {
    const saved = process.env.CRAWLER_CONTACT;
    delete process.env.CRAWLER_CONTACT;
    await f().get(`${base}/live/`);
    expect(uaSeen).toContain(`contact: ${CONTACT_PLACEHOLDER}`);
    process.env.CRAWLER_CONTACT = "https://example.org/bot";
    await f().get(`${base}/live/`);
    expect(uaSeen).toContain("contact: https://example.org/bot");
    if (saved === undefined) delete process.env.CRAWLER_CONTACT; else process.env.CRAWLER_CONTACT = saved;
  });
});
