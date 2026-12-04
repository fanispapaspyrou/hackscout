import { z } from "zod";
import type { Criteria } from "../config.js";
import { localDate } from "../dates.js";
import type { Http } from "../http.js";
import { foldText } from "../normalize.js";
import type { SourceItem } from "../types.js";
import { assertReadable, cleanText } from "./feed.js";
import type { Source, SourceResult } from "./types.js";

/** HackTrack EU (hacktrack-eu.vercel.app): a community list of hackathons in Europe, with a JSON API. */
export const HACKTRACK_URL = "https://hacktrack-eu.vercel.app/api/hackathons?status=upcoming";

// Only the fields we use; unknown fields are ignored.
const hackathonSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  city: z.string().nullish(),
  country_code: z.string().nullish(),
  date_start: z.iso.datetime({ offset: true }),
  date_end: z.iso.datetime({ offset: true }).nullish(),
  topics: z.array(z.string()).nullish(),
  url: z.url(),
});

const responseSchema = z.object({ data: z.array(z.unknown()) });

type Hackathon = z.infer<typeof hackathonSchema>;

function countryName(code: string | null | undefined): string | null {
  if (code === null || code === undefined || !/^[A-Z]{2}$/i.test(code.trim())) return null;
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code.trim().toUpperCase()) ?? null;
  } catch {
    return null;
  }
}

/**
 * HackTrack lists local times as UTC instants (a Zurich end of 23:59:59 is 22:59:59Z), and date-only
 * listings as midnight UTC. In the home country the date is read in the home zone, as the event's
 * other listings are; elsewhere the UTC date (the zone is unknown; extraction corrects it).
 */
function listedDate(instant: string, country: string | null, home: Criteria["home"]): string {
  const atMidnightUtc = /T00:00:00(\.0+)?(Z|\+00:00)$/.test(instant);
  const inHomeCountry = country !== null && foldText(country) === foldText(home.country);
  return inHomeCountry && !atMidnightUtc ? localDate(instant, home.timezone) : instant.slice(0, 10);
}

export function toSourceItem(hackathon: Hackathon, home: Criteria["home"]): SourceItem | null {
  const title = cleanText(hackathon.name);
  if (title === "") return null;
  const city = cleanText(hackathon.city ?? "");
  const country = countryName(hackathon.country_code);
  const isOnline = /^(online|virtual|remote)$/i.test(city);
  // The country goes in the text so the location tier can tell Athens, Greece from elsewhere.
  const location = isOnline
    ? "Online"
    : [city, country].filter((part) => part !== null && part !== "").join(", ");
  const unverified = ["access"];
  if (location === "") unverified.push("location");
  return {
    source: "hacktrack",
    sourceId: hackathon.id,
    url: hackathon.url,
    title,
    organiser: null,
    type: "hackathon",
    startDate: listedDate(hackathon.date_start, country, home),
    endDate: listedDate(hackathon.date_end ?? hackathon.date_start, country, home),
    locationText: location,
    isOnline,
    accessType: null,
    registerUrl: hackathon.url,
    prizes: null,
    tags: hackathon.topics ?? [],
    unverifiedFields: unverified,
  };
}

export class HackTrackSource implements Source {
  readonly name = "hacktrack";

  constructor(
    private readonly http: Http,
    private readonly home: Criteria["home"],
  ) {}

  async fetch(): Promise<SourceResult> {
    const parsed = responseSchema.safeParse(await this.http.getJson(HACKTRACK_URL));
    if (!parsed.success) throw new Error("unexpected response shape (format changed?)");
    const items: SourceItem[] = [];
    const warnings: string[] = [];
    let unreadable = 0;
    for (const raw of parsed.data.data) {
      const hackathon = hackathonSchema.safeParse(raw);
      const item = hackathon.success ? toSourceItem(hackathon.data, this.home) : null;
      if (item === null) {
        unreadable++;
        warnings.push("hacktrack: skipped an unreadable hackathon");
      } else items.push(item);
    }
    assertReadable(parsed.data.data.length, unreadable);
    return { items, warnings };
  }
}
