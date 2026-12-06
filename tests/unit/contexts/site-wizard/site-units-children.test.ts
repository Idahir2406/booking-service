import { describe, expect, it } from "vitest";

import { parseUnitInput } from "@/contexts/site-wizard/utils/site-units.utils";

const base = {
  site_unit_id: 1,
  name: "Doble",
  price_per_night: 80,
  max_guests: 4,
  bathrooms: 1,
  board_options: [
    { code: "room_only", is_included: true, is_default: true, price: 0 },
  ],
};

describe("parseUnitInput max_children", () => {
  it("defaults to max_guests when the client does not send it", () => {
    const result = parseUnitInput(base);
    expect(result.ok && result.value.max_children).toBe(4);
  });

  it("accepts 0 (no children) and values up to max_guests", () => {
    const none = parseUnitInput({ ...base, max_children: 0 });
    const two = parseUnitInput({ ...base, max_children: 2 });
    expect(none.ok && none.value.max_children).toBe(0);
    expect(two.ok && two.value.max_children).toBe(2);
  });

  it("rejects more children than guests", () => {
    const result = parseUnitInput({ ...base, max_children: 5 });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors.join(" ")).toContain("max_children");
  });

  it("rejects negative values", () => {
    expect(parseUnitInput({ ...base, max_children: -1 }).ok).toBe(false);
  });
});
