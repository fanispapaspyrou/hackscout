import { z } from "zod";
import { localDate } from "../dates.js";
import type { Http } from "../http.js";
import type { EventType } from "../event-type.js";
import type { SourceItem } from "../types.js";
import { assertReadable, cleanText, feedName, guessType } from "./feed.js";
import type { Source, SourceResult } from "./types.js";

export const LUMA_DISCOVER_URL = "https://api.lu.ma/discover/get-paginated-events";
const PAGE_SIZE = 50;

export interface LumaNearbyConfig {
  name: string;
  latitude: number;
  longitude: number;
  type?: EventType | undefined;
}

export function lumaNearbyPageUrl(config: LumaNearbyConfig, cursor: string | null): string {
  const url = new URL(LUMA_DISCOVER_URL);
  url.searchParams.set("latitude", String(config.latitude));
  url.searchParams.set("longitude", String(config.longitude));
  url.searchParams.set("pagination_limit", String(PAGE_SIZE));
  if (cursor !== null) url.searchParams.set("pagination_cursor", cursor);
  return url.href;
}

// Only the fields we use; Luma's unknown fields are ignored.
const addressSchema = z
  .object({
    city: z.string().nullish(),
    country: z.string().nullish(),
    full_address: z.string().nullish(),
    city_state: z.string().nullish(),
  })
  .nullish();

const eventSchema = z.object({
  api_id: z.string().min(1),
  name: z.string(),
  /** The event page's slug: luma.com/<url>. */
  url: z.string().min(1),
  start_at: z.iso.datetime({ offset: true }),
  end_at: z.iso.datetime({ offset: true }).nullish(),
  timezone: z.string().nullish(),
  location_type: z.string().nullish(),
  geo_address_info: addressSchema,
});

const entrySchema = z.object({
  event: eventSchema,
  calendar: z.object({ name: z.string().nullish() }).nullish(),
});

const pageSchema = z.object({
  entries: z.array(z.unknown()),
  has_more: z.boolean().nullish(),
  next_cursor: z.string().nullish(),
});

type LumaEntry = z.infer<typeof entrySchema>;

function isValidZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Luma's in-person type is "offline"; anything else it names (online, zoom, …) is remote. */
function isRemote(entry: LumaEntry): boolean {
  const type = entry.event.location_type;
  return type !== null && type !== undefined && type !== "offline";
}

/**
 * "Venue, Street, Nea Ionia 142 34, Greece": the full address when shown, else city and country,
 * else the searched area (the event is near it; hosts can hide the address until you register).
 */
function locationText(entry: LumaEntry, area: string): { text: string; fromArea: boolean } {
  if (isRemote(entry)) return { text: "Online", fromArea: false };
  const geo = entry.event.geo_address_info;
  const text = cleanText(
    geo?.full_address ??
      geo?.city_state ??
      [geo?.city, geo?.country].filter((part) => typeof part === "string").join(", "),
  );
  return text === "" ? { text: cleanText(area), fromArea: true } : { text, fromArea: false };
}

/** The ICS feeds' UID form, so a calendar's ICS item and the same nearby event share a source id. */
export function lumaSourceId(apiId: string): string {
  return `${apiId}@events.lu.ma`;
}

export function toSourceItem(entry: LumaEntry, homeZone: string, area: string): SourceItem | null {
  const event = entry.event;
  const title = cleanText(event.name);
  if (title === "") return null;
  const url = `https://luma.com/${encodeURIComponent(event.url)}`;
  // Luma states each event's zone; the dates are read there (home zone if it is missing or bad).
  const zone =
    event.timezone !== null && event.timezone !== undefined && isValidZone(event.timezone)
      ? event.timezone
      : homeZone;
  const location = locationText(entry, area);
  // Luma events may need the host's approval; only the page says so.
  const unverified = ["access"];
  if (location.text === "" || location.fromArea) unverified.push("location");
  return {
    source: "luma",
    sourceId: lumaSourceId(event.api_id),
    url,
    title,
    organiser: entry.calendar?.name?.trim() || null,
    type: guessType(title) ?? "meetup",
    startDate: localDate(event.start_at, zone),
    endDate: localDate(event.end_at ?? event.start_at, zone),
    locationText: location.text,
    isOnline: isRemote(entry),
    accessType: null,
    registerUrl: url,
    prizes: null,
    tags: [],
    unverifiedFields: unverified,
  };
}

/**
 * Every public Luma event near a point (`kind: luma-nearby`): the JSON Luma's own Discover page reads.
 * Not a documented API, so a format change fails the source loudly instead of returning nothing.
 */
export class LumaNearbySource implements Source {
  readonly name: string;

  constructor(
    private readonly http: Http,
    private readonly config: LumaNearbyConfig,
    /** Used only when an event's own zone is missing. */
    private readonly homeZone: string,
    private readonly maxPages = 6,
  ) {
    this.name = feedName("luma-nearby", config);
  }

  async fetch(): Promise<SourceResult> {
    const items: SourceItem[] = [];
    const warnings: string[] = [];
    let cursor: string | null = null;
    for (let page = 1; ; page++) {
      let data;
      try {
        const parsed = pageSchema.safeParse(
          await this.http.getJson(lumaNearbyPageUrl(this.config, cursor)),
        );
        if (!parsed.success) throw new Error("unexpected response shape (format changed?)");
        data = parsed.data;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (page === 1) throw new Error(`page 1: ${reason}`, { cause: error });
        warnings.push(
          `${this.name} page ${String(page)}: ${reason}; kept ${String(items.length)} items`,
        );
        break;
      }
      let unreadable = 0;
      for (const raw of data.entries) {
        const entry = entrySchema.safeParse(raw);
        const item = entry.success
          ? toSourceItem(entry.data, this.homeZone, this.config.name)
          : null;
        if (item === null) {
          unreadable++;
          warnings.push(`${this.name}: skipped an unreadable event`);
        } else items.push(item);
      }
      if (page === 1) assertReadable(data.entries.length, unreadable);
      cursor = data.next_cursor ?? null;
      if (data.has_more !== true || cursor === null) break;
      if (page >= this.maxPages) {
        warnings.push(`${this.name}: stopped at page ${String(page)}`);
        break;
      }
    }
    return { items, warnings };
  }
}
