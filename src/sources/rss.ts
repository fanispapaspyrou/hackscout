import type { Http } from "../http.js";
import type { SourceItem } from "../types.js";
import {
  assertReadable,
  cleanText,
  decodeEntities,
  feedName,
  fetchFeed,
  firstUrl,
  guessType,
} from "./feed.js";
import type { FeedConfig } from "./ics.js";
import type { Source, SourceResult } from "./types.js";

/** Items read per feed run; feeds list their newest first, and older items were seen already. */
const MAX_ITEMS = 100;

/** Longest feed text kept per item as listing text (stored on the event row). */
const MAX_LISTING_CHARS = 20_000;

/** Link targets kept per item (the application form is usually among the first). */
const MAX_LINKS = 30;

export interface FeedEntry {
  title: string;
  link: string | null;
  id: string | null;
  categories: string[];
  /** The item's own text (full post if the feed carries it, else its summary), markup dropped. */
  summary: string | null;
  /** Absolute http(s) link targets in that text (markup drops them from `summary`). */
  links: string[];
}

/** Text content of an element: CDATA unwrapped, markup dropped, entities decoded. */
function elementText(xml: string): string {
  const unwrapped = xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, data: string) =>
    data.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  );
  return cleanText(decodeEntities(unwrapped.replace(/<[^>]*>/g, " ")));
}

/** Escapes a tag name (e.g. `dc:creator`) for use in a pattern. */
function tagPattern(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function children(xml: string, tag: string): string[] {
  const pattern = new RegExp(
    `<${tagPattern(tag)}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${tagPattern(tag)}>)`,
    "g",
  );
  return [...xml.matchAll(pattern)].map((match) => match[0]);
}

function childText(xml: string, tag: string): string | null {
  const element = children(xml, tag)[0];
  if (element === undefined) return null;
  const text = elementText(element);
  return text === "" ? null : text;
}

interface Body {
  summary: string | null;
  links: string[];
}

/**
 * Text and links of an HTML body (`content:encoded`, `description`, Atom `content`): feeds put the
 * post's HTML in CDATA or escape it, so markup is dropped after decoding as well.
 */
function bodyText(xml: string, tag: string): Body | null {
  const html = childText(xml, tag);
  if (html === null) return null;
  const visible = html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const plain = cleanText(decodeEntities(visible.replace(/<[^>]*>/g, " ")));
  if (plain === "") return null;
  const links = new Set<string>();
  for (const anchor of visible.matchAll(/<a\s[^>]*>/gi)) {
    const href = attribute(anchor[0], "href");
    if (href === null) continue;
    try {
      const url = new URL(href);
      if (url.protocol === "https:" || url.protocol === "http:") links.add(url.toString());
    } catch {
      // relative or malformed: not usable as evidence of an absolute link
    }
  }
  return { summary: plain, links: [...links].slice(0, MAX_LINKS) };
}

const NO_BODY: Body = { summary: null, links: [] };

function attribute(element: string, name: string): string | null {
  const value = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(element);
  const raw = value?.[2] ?? value?.[3];
  return raw === undefined ? null : decodeEntities(raw);
}

/** Atom entries link their page as `<link rel="alternate" href="…"/>` (rel defaults to alternate). */
function atomLink(entry: string): string | null {
  for (const link of children(entry, "link")) {
    const rel = attribute(link, "rel");
    if (rel === null || rel === "alternate") return attribute(link, "href");
  }
  return null;
}

/**
 * Reads RSS 2.0 `<item>`s and Atom `<entry>`s with patterns (no XML dependency). Throws if the text is
 * neither, e.g. an HTML error page, so the source counts as failed.
 */
export function parseFeed(xml: string): FeedEntry[] {
  const isRss = /<rss[\s>]|<rdf:RDF[\s>]/.test(xml);
  const isAtom = /<feed[\s>]/.test(xml);
  if (!isRss && !isAtom) throw new Error("not an RSS or Atom feed");
  // Comments could hide or fake items.
  const body = xml.replace(/<!--[\s\S]*?-->/g, "");
  if (isRss) {
    return children(body, "item").map((item) => ({
      title: childText(item, "title") ?? "",
      link: firstUrl(childText(item, "link") ?? ""),
      id: childText(item, "guid"),
      categories: children(item, "category")
        .map(elementText)
        .filter((c) => c !== ""),
      ...(bodyText(item, "content:encoded") ?? bodyText(item, "description") ?? NO_BODY),
    }));
  }
  return children(body, "entry").map((entry) => ({
    title: childText(entry, "title") ?? "",
    link: atomLink(entry),
    id: childText(entry, "id"),
    categories: children(entry, "category")
      .map((c) => attribute(c, "term") ?? "")
      .filter((c) => c !== ""),
    ...(bodyText(entry, "content") ?? bodyText(entry, "summary") ?? NO_BODY),
  }));
}

/**
 * The feed's own text for an item: extraction evidence when the item's page refuses us (401/403).
 * Some sites (Opportunity Desk) block automated page reads but serve the full post in their feed.
 */
export function feedListingText(entry: FeedEntry, summary: string): string {
  const lines = [`Post: ${entry.title}`];
  if (entry.link !== null) lines.push(`Post page: ${entry.link}`);
  if (entry.links.length > 0) lines.push(`Links in the post: ${entry.links.join(" ")}`);
  lines.push("", summary.slice(0, MAX_LISTING_CHARS));
  return lines.join("\n");
}

/**
 * Any RSS or Atom feed listed in criteria.yaml (`kind: rss`). Feeds give no event dates (the item
 * date is when it was posted), so dates, place and access all come from the page extraction.
 */
export class RssSource implements Source {
  readonly name: string;

  constructor(
    private readonly http: Http,
    private readonly config: FeedConfig,
  ) {
    this.name = feedName("rss", config);
  }

  async fetch(): Promise<SourceResult> {
    const entries = parseFeed(await fetchFeed(this.http, this.config.url));
    const items: SourceItem[] = [];
    const warnings: string[] = [];
    if (entries.length > MAX_ITEMS) {
      warnings.push(
        `${this.name}: read the first ${String(MAX_ITEMS)} of ${String(entries.length)} items`,
      );
    }
    const read = entries.slice(0, MAX_ITEMS);
    let unreadable = 0;
    for (const entry of read) {
      if (entry.title === "" || entry.link === null) {
        unreadable++;
        warnings.push(`${this.name}: skipped an item without a title or link`);
        continue;
      }
      items.push({
        source: "rss",
        sourceId: entry.id ?? entry.link,
        url: entry.link,
        title: entry.title,
        // A feed's author is whoever posted the item, not the event's organiser.
        organiser: null,
        type: guessType(entry.title) ?? this.config.type ?? "other",
        startDate: null,
        endDate: null,
        locationText: "",
        isOnline: false,
        accessType: null,
        registerUrl: entry.link,
        prizes: null,
        tags: entry.categories,
        unverifiedFields: ["dates", "location", "access"],
        ...(entry.summary === null ? {} : { listingText: feedListingText(entry, entry.summary) }),
      });
    }
    assertReadable(read.length, unreadable);
    return { items, warnings };
  }
}
