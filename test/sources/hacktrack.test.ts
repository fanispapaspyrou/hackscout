import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { HACKTRACK_URL, HackTrackSource, toSourceItem } from "../../src/sources/hacktrack.js";

const home = { city: "Athens", country: "Greece", timezone: "Europe/Athens" };
import { PageHttp } from "./page-http.js";

describe("HackTrackSource", () => {
  it("maps a recorded API response to source items", async () => {
    // Trimmed real response from hacktrack-eu.vercel.app/api/hackathons, recorded 2026-12-05.
    const body = await readFile("test/fixtures/hacktrack/upcoming.json", "utf8");
    const { items, warnings } = await new HackTrackSource(
      new PageHttp({ [HACKTRACK_URL]: body }),
      home,
    ).fetch();

    expect(warnings).toEqual([]);
    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({
      source: "hacktrack",
      sourceId: "e1fc257a-d61b-4d15-ab5b-348523327532",
      url: "https://luma.com/oj617tvc",
      title: "Forgis x NVIDIA Physical AI Hackathon",
      organiser: null,
      type: "hackathon",
      startDate: "2026-12-11",
      endDate: "2026-12-13",
      locationText: "Zurich, Switzerland",
      isOnline: false,
      accessType: null,
      registerUrl: "https://luma.com/oj617tvc",
      prizes: null,
      tags: ["AI"],
      unverifiedFields: ["access"],
    });
    expect(items[0]?.locationText).toBe("Paris, France");
  });

  it("fails loudly when every item is unreadable", async () => {
    const http = new PageHttp({ [HACKTRACK_URL]: '{"data":[{"id":"x"}]}' });
    await expect(new HackTrackSource(http, home).fetch()).rejects.toThrow(/format changed/);
  });

  it("reads home-country dates in the home zone and handles online or countryless items", () => {
    const base = {
      id: "h1",
      name: "Athens AI Hack",
      city: "Athens",
      country_code: "GR",
      date_start: "2027-03-19T22:00:00+00:00",
      date_end: "2027-03-21T21:59:59+00:00",
      url: "https://example.org/hack",
    };
    expect(toSourceItem(base, home)).toMatchObject({
      locationText: "Athens, Greece",
      startDate: "2027-03-20",
      endDate: "2027-03-21",
    });
    // Date-only listings (midnight UTC) keep their date.
    const dateOnly = { ...base, date_start: "2027-03-20T00:00:00+00:00", date_end: null };
    expect(toSourceItem(dateOnly, home)).toMatchObject({
      startDate: "2027-03-20",
      endDate: "2027-03-20",
    });
    expect(toSourceItem({ ...base, city: "Online", country_code: null }, home)).toMatchObject({
      isOnline: true,
      locationText: "Online",
    });
    const nowhere = toSourceItem({ ...base, city: null, country_code: null }, home);
    expect(nowhere?.locationText).toBe("");
    expect(nowhere?.unverifiedFields).toContain("location");
  });
});
