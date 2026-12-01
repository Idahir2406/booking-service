import { describe, expect, it } from "vitest";

import { emailListSchema } from "@/src/contexts/shared/configs/envs";

describe("BOOKING_ADMIN_EMAILS parsing", () => {
  it("splits a comma-separated list, trimming and de-duplicating", () => {
    expect(emailListSchema.parse(" a@v4p.com, b@v4p.com ,,a@v4p.com ")).toEqual(["a@v4p.com", "b@v4p.com"]);
  });

  it("accepts a single email", () => {
    expect(emailListSchema.parse("reservas@viajes4patas.com")).toEqual(["reservas@viajes4patas.com"]);
  });

  it("rejects an invalid entry or an empty list", () => {
    expect(emailListSchema.safeParse("a@v4p.com, nope").success).toBe(false);
    expect(emailListSchema.safeParse(" , ").success).toBe(false);
  });
});
