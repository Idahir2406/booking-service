import { describe, expect, it } from "vitest";

import {
  checkLinkDistance,
  descriptionGaps,
  isEmptyLegacyText,
  isLinkableProfileMode,
  legacyCoordinates,
  LINK_MAX_DISTANCE_M,
  type LinkCurrentValues,
  type LinkProviderValues,
  mergeAppendedImages,
  planLinkFillRevert,
  planLinkGapFill,
  readAppendedImages,
  readLinkFills,
  readPreviousDerived,
} from "@/contexts/providers/admin/domain/provider-link";

const EMPTY: LinkCurrentValues = {
  geolat: null,
  geolng: null,
  description1_l1: null,
  description2_l1: null,
};

const PROVIDER: LinkProviderValues = {
  geolat: "41.385064",
  geolng: "2.173404",
  description1_l1: "Hotel tranquilo junto al mar.",
  description2_l1: "<p>Hotel tranquilo junto al mar.</p>",
};

describe("isLinkableProfileMode", () => {
  it("only legacy (null/empty = legacy default)", () => {
    expect(isLinkableProfileMode("legacy")).toBe(true);
    expect(isLinkableProfileMode(null)).toBe(true);
    expect(isLinkableProfileMode("")).toBe(true);
    expect(isLinkableProfileMode("booking")).toBe(false);
    expect(isLinkableProfileMode("provider")).toBe(false);
  });
});

describe("checkLinkDistance", () => {
  const hotel = { latitude: 41.385064, longitude: 2.173404 };

  it("allows a profile within 1 km", () => {
    // ~556 m north.
    const result = checkLinkDistance(
      { geolat: "41.39", geolng: "2.173404" },
      hotel,
    );
    expect(result.allowed).toBe(true);
    expect(result.distance_m).toBeGreaterThan(500);
    expect(result.distance_m).toBeLessThan(600);
    expect(result.site_without_coords).toBe(false);
  });

  it("refuses a profile farther than 1 km and reports the distance", () => {
    // ~2.2 km north.
    const result = checkLinkDistance(
      { geolat: "41.405", geolng: "2.173404" },
      hotel,
    );
    expect(result.allowed).toBe(false);
    expect(result.distance_m).toBeGreaterThan(LINK_MAX_DISTANCE_M);
    expect(result.distance_m).toBeLessThan(2300);
  });

  it("accepts comma decimals of legacy rows", () => {
    const result = checkLinkDistance(
      { geolat: "41,385064", geolng: "2,173404" },
      hotel,
    );
    expect(result).toEqual({
      allowed: true,
      distance_m: 0,
      site_without_coords: false,
    });
  });

  it.each([
    ["", ""],
    [null, null],
    ["0", "0"],
    ["41.39", "0"],
    ["abc", "2.1"],
  ])("site coords %s,%s are empty: allowed, gap to fill", (lat, lng) => {
    expect(checkLinkDistance({ geolat: lat, geolng: lng }, hotel)).toEqual({
      allowed: true,
      distance_m: null,
      site_without_coords: true,
    });
  });

  it("hotel without coordinates cannot be checked: allowed", () => {
    expect(
      checkLinkDistance(
        { geolat: "41.39", geolng: "2.17" },
        { latitude: null, longitude: null },
      ),
    ).toEqual({ allowed: true, distance_m: null, site_without_coords: false });
  });

  it("legacyCoordinates parses valid pairs only", () => {
    expect(legacyCoordinates("41.1", "-3.2")).toEqual({
      latitude: 41.1,
      longitude: -3.2,
    });
    expect(legacyCoordinates("95", "2")).toBeNull();
  });
});

describe("planLinkGapFill", () => {
  it("fills every empty field of a bare profile", () => {
    expect(planLinkGapFill(EMPTY, PROVIDER)).toEqual([
      { table: "jsites1", column: "geolat", value: "41.385064" },
      { table: "jsites1", column: "geolng", value: "2.173404" },
      {
        table: "jsites2",
        column: "description1_l1",
        value: "Hotel tranquilo junto al mar.",
      },
      {
        table: "jsites2",
        column: "description2_l1",
        value: "<p>Hotel tranquilo junto al mar.</p>",
      },
    ]);
  });

  it("never overwrites a V4P value", () => {
    const current: LinkCurrentValues = {
      geolat: "41.39",
      geolng: "2.17",
      description1_l1: "Texto propio",
      description2_l1: "<p>Texto largo propio</p>",
    };
    expect(planLinkGapFill(current, PROVIDER)).toEqual([]);
  });

  it("treats empty tags, whitespace and 0 coordinates as gaps", () => {
    const current: LinkCurrentValues = {
      geolat: "0",
      geolng: "0",
      description1_l1: "  ",
      description2_l1: "<p>&nbsp;</p>",
    };
    expect(
      planLinkGapFill(current, PROVIDER).map(fill => fill.column),
    ).toEqual(["geolat", "geolng", "description1_l1", "description2_l1"]);
  });

  it("only fills the empty description", () => {
    const current = { ...EMPTY, geolat: "41.39", geolng: "2.17" };
    current.description1_l1 = "Corta propia";
    expect(planLinkGapFill(current, PROVIDER)).toEqual([
      {
        table: "jsites2",
        column: "description2_l1",
        value: "<p>Hotel tranquilo junto al mar.</p>",
      },
    ]);
  });

  it("skips what the provider does not have", () => {
    const provider: LinkProviderValues = {
      geolat: null,
      geolng: "2.1",
      description1_l1: null,
      description2_l1: "<p></p>",
    };
    expect(planLinkGapFill(EMPTY, provider)).toEqual([]);
  });

  it("descriptionGaps / isEmptyLegacyText", () => {
    expect(
      descriptionGaps({ description1_l1: "x", description2_l1: "<br>" }),
    ).toEqual({ short: false, long: true });
    expect(isEmptyLegacyText(undefined)).toBe(true);
    expect(isEmptyLegacyText("<b>a</b>")).toBe(false);
  });
});

describe("planLinkFillRevert", () => {
  const fills = planLinkGapFill(EMPTY, PROVIDER);

  it("clears values still equal to what the link wrote", () => {
    const current = {
      "jsites1.geolat": "41.385064",
      "jsites1.geolng": "2.173404",
      "jsites2.description1_l1": "Hotel tranquilo junto al mar.",
      "jsites2.description2_l1": "<p>Hotel tranquilo junto al mar.</p>",
    };
    expect(planLinkFillRevert(fills, current)).toEqual(
      fills.map(fill => ({ ...fill, value: "" })),
    );
  });

  it("keeps values edited after the link", () => {
    const current = {
      "jsites1.geolat": "41.385064",
      "jsites1.geolng": "2.18",
      "jsites2.description1_l1": "Editada por el anfitrión",
      "jsites2.description2_l1": null,
    };
    expect(planLinkFillRevert(fills, current)).toEqual([
      { table: "jsites1", column: "geolat", value: "" },
    ]);
  });
});

describe("snapshot readers", () => {
  it("readLinkFills drops unknown or malformed entries", () => {
    expect(
      readLinkFills({
        v4p_filled: [
          { table: "jsites1", column: "geolat", value: "1" },
          { table: "jsites1", column: "name", value: "x" },
          { table: "jsites2", column: "description1_l1", value: 3 },
          "bad",
        ],
      }),
    ).toEqual([{ table: "jsites1", column: "geolat", value: "1" }]);
    expect(readLinkFills(null)).toEqual([]);
  });

  it("readAppendedImages keeps safe unique names", () => {
    expect(
      readAppendedImages({
        v4p_appended_images: ["a.webp", "../x.jpg", "a.webp", 5, "b-1.jpg"],
      }),
    ).toEqual(["a.webp", "b-1.jpg"]);
  });

  it("mergeAppendedImages appends without duplicates", () => {
    expect(mergeAppendedImages(["a.webp"], ["a.webp", " b.webp ", ""])).toEqual(
      ["a.webp", "b.webp"],
    );
  });

  it("readPreviousDerived", () => {
    expect(
      readPreviousDerived({
        v4p_previous_derived: { precio: "60", capacity: 4, rooms: "2" },
      }),
    ).toEqual({ precio: "60", capacity: "4", rooms: "2", banos: "" });
    expect(readPreviousDerived({})).toBeNull();
  });
});
