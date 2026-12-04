import { describe, expect, it } from "vitest";
import {
  FakeScraper,
  FIRECRAWL_SCRAPE_URL,
  FirecrawlFallbackHttp,
  FirecrawlScraper,
  monthKey,
  ScrapeBudget,
} from "../src/firecrawl.js";
import { HttpError, type Http } from "../src/http.js";
import { createReplayDeps, runPipeline } from "../src/scout.js";

class MemorySettings {
  readonly values = new Map<string, string>();
  getSetting(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }
  saveSetting(key: string, value: string): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
}

/** Plain fetch stand-in: each URL answers a fixed status (200 = "<p>plain</p>"). */
class StatusHttp implements Http {
  constructor(private readonly statuses: Record<string, number>) {}
  getJson(): Promise<unknown> {
    return Promise.resolve({});
  }
  getText(url: string): Promise<string> {
    const status = this.statuses[url] ?? 200;
    return status === 200
      ? Promise.resolve("<p>plain</p>")
      : Promise.reject(new HttpError(`GET ${url} failed: HTTP ${String(status)}`, status));
  }
}

const NOW = new Date("2026-12-05T10:00:00Z");

function setup(perMonth = 10, perRun = 5, statuses: Record<string, number> = {}) {
  const settings = new MemorySettings();
  const budget = new ScrapeBudget(settings, { perMonth, perRun }, () => NOW);
  const scraper = new FakeScraper({
    "https://blocked.example/": "<p>rendered</p>",
    "https://spa.example/": "<a href='/e/1'>A rendered event title here</a>",
  });
  const http = new FirecrawlFallbackHttp(new StatusHttp(statuses), scraper, budget);
  return { settings, budget, scraper, http };
}

describe("FirecrawlFallbackHttp", () => {
  it("uses the plain fetch when it works", async () => {
    const { http, scraper, budget } = setup();
    expect(await http.getText("https://ok.example/")).toBe("<p>plain</p>");
    expect(scraper.requested).toEqual([]);
    expect(budget.notes()).toEqual([]);
  });

  it("renders a blocked page through Firecrawl and counts it for the month", async () => {
    const { http, settings, budget } = setup(10, 5, { "https://blocked.example/": 403 });
    expect(await http.getText("https://blocked.example/")).toBe("<p>rendered</p>");
    expect(settings.values.get(monthKey(NOW))).toBe("1");
    expect(budget.notes()).toEqual(["Firecrawl: 1 pages (1 read, 0 failed); 1/10 this month"]);
  });

  it("leaves other errors alone (a gone page is not retried)", async () => {
    const { http, scraper } = setup(10, 5, { "https://gone.example/": 404 });
    await expect(http.getText("https://gone.example/")).rejects.toMatchObject({ status: 404 });
    expect(scraper.requested).toEqual([]);
  });

  it("keeps the original status when Firecrawl fails too", async () => {
    const { http, budget } = setup(10, 5, { "https://nowhere.example/": 403 });
    const error: unknown = await http.getText("https://nowhere.example/").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 403 });
    expect((error as HttpError).message).toMatch(
      /HTTP 403; Firecrawl fallback failed: .*no recorded page/,
    );
    expect(budget.notes()[0]).toMatch(/1 pages \(0 read, 1 failed\)/);
  });

  it("stops at the monthly cap and says so", async () => {
    const { http, settings, budget, scraper } = setup(2, 5, { "https://blocked.example/": 403 });
    settings.values.set(monthKey(NOW), "2");
    await expect(http.getText("https://blocked.example/")).rejects.toMatchObject({ status: 403 });
    expect(scraper.requested).toEqual([]);
    expect(budget.capReached).toBe("month");
    expect(budget.notes()).toContain("Firecrawl: monthly cap of 2 pages reached");
  });

  it("stops at the per-run cap", async () => {
    const { http, budget } = setup(10, 1, { "https://blocked.example/": 403 });
    await http.getText("https://blocked.example/");
    await expect(http.getText("https://blocked.example/")).rejects.toMatchObject({ status: 403 });
    expect(budget.capReached).toBe("run");
  });

  it("renders listing pages on request, within the budget", async () => {
    const { http, budget } = setup(10, 1);
    expect(await http.render("https://spa.example/")).toContain("A rendered event title");
    await expect(http.render("https://spa.example/")).rejects.toThrow(/run cap reached/);
    expect(budget.capReached).toBe("run");
  });
});

describe("FirecrawlScraper", () => {
  it("asks for raw HTML and returns it", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn = ((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(
        new Response(JSON.stringify({ success: true, data: { rawHtml: "<p>x</p>" } })),
      );
    }) as typeof fetch;
    expect(await new FirecrawlScraper("fc-test", fetchFn).scrapeHtml("https://a.example/")).toBe(
      "<p>x</p>",
    );
    expect(calls[0]?.url).toBe(FIRECRAWL_SCRAPE_URL);
    expect(
      JSON.parse(typeof calls[0]?.init?.body === "string" ? calls[0].init.body : "{}"),
    ).toMatchObject({
      url: "https://a.example/",
      formats: ["rawHtml"],
    });
  });

  it("never puts the API key in its errors", async () => {
    const fetchFn = (() =>
      Promise.resolve(new Response("unauthorized fc-secret", { status: 401 }))) as typeof fetch;
    const error: unknown = await new FirecrawlScraper("fc-secret", fetchFn)
      .scrapeHtml("https://a.example/")
      .catch((e: unknown) => e);
    expect(String(error)).toBe("Error: Firecrawl HTTP 401");
  });
});

describe("Firecrawl in the pipeline", () => {
  it("notes its use on the run and sends one notice per month when the cap is hit", async () => {
    const deps = await createReplayDeps("test/fixtures/replay-basic");
    const budget = new ScrapeBudget(deps.store, { perMonth: 0, perRun: 5 }, deps.now);
    expect(await budget.take()).toBe(false);

    const first = await runPipeline({ ...deps, scrapeBudget: budget });
    expect(first.errors).toContain("Firecrawl: monthly cap of 0 pages reached");
    const notices = () =>
      deps.messenger.sent.filter((m) => m.html.includes("Firecrawl's monthly cap"));
    expect(notices()).toHaveLength(1);

    await runPipeline({ ...deps, scrapeBudget: budget });
    expect(notices()).toHaveLength(1);
  });
});

describe("Firecrawl hardening", () => {
  it("treats a non-2xx target status as a failure", async () => {
    const fetchFn = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: { rawHtml: "<h1>403 Forbidden</h1>", metadata: { statusCode: 403 } },
          }),
        ),
      )) as typeof fetch;
    await expect(
      new FirecrawlScraper("fc-x", fetchFn).scrapeHtml("https://a.example/"),
    ).rejects.toThrow("Firecrawl: the site answered HTTP 403");
  });

  it("keeps the 403 when the budget store fails, and notes it", async () => {
    const budget = new ScrapeBudget(
      {
        getSetting: () => Promise.reject(new Error("db down")),
        saveSetting: () => Promise.resolve(),
      },
      { perMonth: 10, perRun: 5 },
      () => NOW,
    );
    const http = new FirecrawlFallbackHttp(
      new StatusHttp({ "https://blocked.example/": 403 }),
      new FakeScraper({}),
      budget,
    );
    await expect(http.getText("https://blocked.example/")).rejects.toMatchObject({ status: 403 });
    expect(budget.notes()).toEqual(["Firecrawl skipped: budget store failed: db down"]);
  });
});
