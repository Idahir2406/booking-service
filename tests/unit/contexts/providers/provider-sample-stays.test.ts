import { describe, expect, it } from "vitest";

import {
  SAMPLE_STAY_ADULTS,
  SAMPLE_STAY_PLAN,
  sampleStays,
} from "@/src/contexts/providers/domain/provider-sample-stays";

describe("provider sample stays", () => {
  it("starts with today + 30 and probes other dates in order", () => {
    const stays = sampleStays("2026-12-06");
    expect(stays).toHaveLength(SAMPLE_STAY_PLAN.length);
    expect(stays[0]).toEqual({
      checkin: "2027-01-05",
      checkout: "2027-01-07",
      nights: 2,
      adults: SAMPLE_STAY_ADULTS,
    });
    expect(stays.map(stay => stay.checkin)).toEqual([
      "2027-01-05",
      "2026-12-20",
      "2027-02-04",
      "2027-03-06",
      "2027-05-05",
    ]);
  });

  it("checkout is checkin + nights and every stay has 2+ nights", () => {
    for (const stay of sampleStays("2026-02-27")) {
      expect(stay.nights).toBeGreaterThanOrEqual(2);
      const ms =
        Date.parse(`${stay.checkout}T00:00:00Z`) -
        Date.parse(`${stay.checkin}T00:00:00Z`);
      expect(ms / 86_400_000).toBe(stay.nights);
    }
  });
});
