import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { LumaSource } from "../../src/sources/luma.js";
import {
  LumaNearbySource,
  lumaNearbyPageUrl,
  lumaSourceId,
  toSourceItem,
} from "../../src/sources/luma-nearby.js";
import { PageHttp } from "./page-http.js";

const athens = { name: "Athens", latitude: 37.9838, longitude: 23.7275 };

// Trimmed real responses from api.lu.ma/discover/get-paginated-events near Athens, recorded
// 2026-12-05 (one real page, split in two to exercise the cursor).
async function pages(): Promise<Record<string, string>> {
  return {
    [lumaNearbyPageUrl(athens, null)]: await readFile(
      "test/fixtures/luma-nearby/athens-page-1.json",
      "utf8",
    ),
    [lumaNearbyPageUrl(athens, "cursor-page-2")]: await readFile(
      "test/fixtures/luma-nearby/athens-page-2.json",
      "utf8",
    ),
  };
}

describe("LumaNearbySource", () => {
  it("follows the cursor and maps events to source items", async () => {
    const http = new PageHttp(await pages());
    const source = new LumaNearbySource(http, athens, "Europe/Athens");
    const { items, warnings } = await source.fetch();

    expect(source.name).toBe("luma-nearby: Athens");
    expect(warnings).toEqual([]);
    expect(http.requested).toHaveLength(2);
    expect(items.map((item) => item.title)).toEqual([
      "Lovable x Side Quest Hackathon: AI for Human Connection",
      "Codex Community Meetup — Athens",
      "Feel the AGI",
    ]);
    expect(items[0]).toEqual({
      source: "luma",
      sourceId: "evt-Zlh13XqEZMrdv1W@events.lu.ma",
      url: "https://luma.com/kxirntqt",
      title: "Lovable x Side Quest Hackathon: AI for Human Connection",
      organiser: "Lovable Events - Greece",
      type: "hackathon",
      startDate: "2026-12-06",
      endDate: "2026-12-06",
      locationText: "Zone01 Athens, Kidonion 136, Nea Ionia 142 34, Greece",
      isOnline: false,
      accessType: null,
      registerUrl: "https://luma.com/kxirntqt",
      prizes: null,
      tags: [],
      unverifiedFields: ["access"],
    });
    expect(items[1]?.type).toBe("meetup");
    expect(items[1]?.locationText).toBe("WHEN Hub, Sokratous 29, Athina 105 52, Greece");
  });

  it("fails loudly when the response format changes", async () => {
    const http = new PageHttp({ [lumaNearbyPageUrl(athens, null)]: '{"events": []}' });
    await expect(new LumaNearbySource(http, athens, "Europe/Athens").fetch()).rejects.toThrow(
      /format changed/,
    );
  });

  it("keeps earlier pages when a later page fails", async () => {
    const all = await pages();
    const http = new PageHttp({
      [lumaNearbyPageUrl(athens, null)]: all[lumaNearbyPageUrl(athens, null)] ?? "",
    });
    const { items, warnings } = await new LumaNearbySource(http, athens, "Europe/Athens").fetch();
    expect(items).toHaveLength(2);
    expect(warnings).toEqual([expect.stringMatching(/page 2: .*kept 2 items/)]);
  });

  it("stops at maxPages with a warning", async () => {
    const http = new PageHttp(await pages());
    const { items, warnings } = await new LumaNearbySource(
      http,
      athens,
      "Europe/Athens",
      1,
    ).fetch();
    expect(items).toHaveLength(2);
    expect(warnings).toEqual(["luma-nearby: Athens: stopped at page 1"]);
  });
});

describe("luma-nearby toSourceItem", () => {
  const base = {
    api_id: "evt-AjacCC687TIauhA",
    name: "Late Night Hack",
    url: "late-hack",
    start_at: "2026-12-10T22:30:00.000Z",
    end_at: "2026-12-11T02:00:00.000Z",
    timezone: "Europe/Athens",
    location_type: "offline",
    geo_address_info: { city: "Athina", country: "Greece" },
  };

  it("reads dates in the event's own zone, else the home zone", () => {
    expect(toSourceItem({ event: base }, "UTC", "Athens")?.startDate).toBe("2026-12-11");
    const noZone = { event: { ...base, timezone: "Not/AZone" } };
    expect(toSourceItem(noZone, "UTC", "Athens")?.startDate).toBe("2026-12-10");
  });

  it("treats any non-offline type as online and falls back to the searched area", () => {
    const zoom = toSourceItem({ event: { ...base, location_type: "zoom" } }, "UTC", "Athens");
    expect(zoom).toMatchObject({ isOnline: true, locationText: "Online" });
    const hidden = toSourceItem({ event: { ...base, geo_address_info: null } }, "UTC", "Athens");
    expect(hidden).toMatchObject({ isOnline: false, locationText: "Athens", organiser: null });
    expect(hidden?.unverifiedFields).toContain("location");
  });

  it("uses the ICS feed's source id, so the same event from both Luma sources is stored once", async () => {
    const feed = "https://api.lu.ma/ics/get?entity=discover&id=discplace-x";
    const ics = new LumaSource(
      new PageHttp({ [feed]: await readFile("test/fixtures/luma/budapest.ics", "utf8") }),
      { url: feed, name: "B" },
      "Europe/Athens",
    );
    const icsIds = (await ics.fetch()).items.map((item) => item.sourceId);
    expect(icsIds).toContain(lumaSourceId("evt-AjacCC687TIauhA"));
    expect(toSourceItem({ event: base }, "UTC", "Athens")?.sourceId).toBe(
      lumaSourceId("evt-AjacCC687TIauhA"),
    );
  });
});
