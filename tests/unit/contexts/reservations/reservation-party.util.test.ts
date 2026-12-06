import { describe, expect, it } from "vitest";

import {
  formatParty,
  reservationParty,
} from "@/contexts/reservations/utils/reservation-party.util";

describe("reservationParty", () => {
  it("splits guests into adults and children", () => {
    expect(reservationParty(3, [5])).toEqual({
      adults: 2,
      children: 1,
      children_ages: [5],
    });
  });

  it("treats a party without ages as all adults", () => {
    expect(reservationParty(2, null)).toEqual({
      adults: 2,
      children: 0,
      children_ages: null,
    });
  });

  it("drops invalid ages and keeps at least one adult", () => {
    expect(reservationParty(2, [4, 18, -1, 2.5, 9])).toEqual({
      adults: 1,
      children: 2,
      children_ages: [4, 9],
    });
  });
});

describe("formatParty", () => {
  it("shows only the total for legacy reservations", () => {
    expect(formatParty(3, null)).toBe("3");
  });

  it("describes adults and children with ages", () => {
    expect(formatParty(3, [5])).toBe("2 adultos, 1 niño (5 años)");
    expect(formatParty(4, [0, 1, 7])).toBe(
      "1 adulto, 3 niños (menos de 1 año, 1 año, 7 años)",
    );
  });
});
