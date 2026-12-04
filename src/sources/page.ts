import type { EventType } from "../event-type.js";
import type { Renderer } from "../firecrawl.js";
import type { Http } from "../http.js";
import type { SourceItem } from "../types.js";
import { cleanText, decodeEntities, feedName, fetchFeed, guessType } from "./feed.js";
import type { Source, SourceResult } from "./types.js";

export interface PageSourceConfig {
  name: string;
  url: string;
  /** Regular expression an absolute link must match to count as an event (e.g. the site's post URLs). */
  linkPattern: string;
  type?: EventType | undefined;
  /** Fetch through Firecrawl even when a plain fetch works: for listings built by JavaScript. */
  render?: boolean | undefined;
}

/** Shorter link texts are menu items ("News", "Contact"), not event titles. */
const MIN_TITLE_LENGTH = 15;
/** A listing page lists its newest posts first; older ones are not worth a look. */
const MAX_ITEMS = 40;

/** Screen-reader hints sites put inside links ("(opens in a new tab)"): not part of the title. */
const HINT =
  "(?:link\\s+)?opens?\\s+in\\s+(?:a\\s+)?new\\s+(?:tab|window)|link\\s+is\\s+external|external\\s+link";
/** Only in parentheses, or as the very end of the link text: never from inside a real title. */
const LINK_HINT = new RegExp(`\\s*\\(\\s*(?:${HINT})\\s*\\)|\\s*\\b(?:${HINT})\\s*$`, "gi");

/** Each link on the page whose URL matches `pattern`, with its text; first occurrence wins. */
export function matchingLinks(
  html: string,
  pageUrl: string,
  pattern: RegExp,
): { url: string; title: string }[] {
  const found = new Map<string, string>();
  for (const match of html.matchAll(
    /<a\b[^>]*\shref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    const raw = decodeEntities(match[1] ?? match[2] ?? "").trim();
    let url: string;
    try {
      const parsed = new URL(raw, pageUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      parsed.hash = "";
      url = parsed.href;
    } catch {
      continue;
    }
    if (url === pageUrl || !pattern.test(url)) continue;
    const text = decodeEntities((match[3] ?? "").replace(/<[^>]+>/g, " "));
    const title = cleanText(text.replace(LINK_HINT, " "));
    if (title.length < MIN_TITLE_LENGTH) continue;
    if (!found.has(url)) found.set(url, title);
  }
  return [...found].map(([url, title]) => ({ url, title }));
}

/**
 * A site with no feed (`kind: page`): the links on one listing page that match `linkPattern`, each
 * an event candidate titled by its link text. The free rules filter them on that title; extraction
 * reads each event's own page for dates, place and access.
 */
export class PageSource implements Source {
  readonly name: string;
  private readonly pattern: RegExp;

  constructor(
    private readonly http: Http,
    private readonly config: PageSourceConfig,
    /** Firecrawl, when FIRECRAWL_API_KEY is set; required for `render: true`. */
    private readonly renderer: Renderer | null,
  ) {
    this.name = feedName("page", config);
    this.pattern = new RegExp(config.linkPattern);
  }

  private async html(): Promise<string> {
    if (this.config.render !== true) return fetchFeed(this.http, this.config.url);
    if (this.renderer === null) throw new Error("render: true needs FIRECRAWL_API_KEY");
    return this.renderer.render(this.config.url);
  }

  async fetch(): Promise<SourceResult> {
    const links = matchingLinks(await this.html(), this.config.url, this.pattern);
    // No match at all means the site changed its links (or the pattern is wrong): fail loudly.
    if (links.length === 0) throw new Error("no links match linkPattern (page changed?)");
    const warnings: string[] = [];
    if (links.length > MAX_ITEMS) {
      warnings.push(
        `${this.name}: kept the first ${String(MAX_ITEMS)} of ${String(links.length)} links`,
      );
    }
    const items: SourceItem[] = links.slice(0, MAX_ITEMS).map(({ url, title }) => ({
      source: "page",
      sourceId: url,
      url,
      title,
      organiser: null,
      type: guessType(title) ?? this.config.type ?? "other",
      startDate: null,
      endDate: null,
      locationText: "",
      isOnline: false,
      accessType: null,
      registerUrl: null,
      prizes: null,
      tags: [],
      unverifiedFields: ["dates", "location", "access"],
    }));
    return { items, warnings };
  }
}
