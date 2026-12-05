import type { MysqlService } from "@/src/contexts/shared/services/mysql.service";

import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { vi } from "vitest";

import { AdminReservationListQueryDto } from "@/src/contexts/reservations/dto/admin-reservation-list.dto";
import {
  ReservationsAdminListService,
  todayInTimezone,
} from "@/src/contexts/reservations/services/reservations-admin-list.service";
import {
  buildReservationAdminListQuery,
  type ReservationAdminListFilters,
} from "@/src/contexts/reservations/utils/reservation-admin-list.util";

const filters = (
  overrides: Partial<ReservationAdminListFilters> = {},
): ReservationAdminListFilters => ({ limit: 25, offset: 0, ...overrides });

const parse = async (plain: Record<string, unknown>) => {
  const dto = plainToInstance(AdminReservationListQueryDto, plain, {
    enableImplicitConversion: true,
  });
  return { dto, errors: await validate(dto) };
};

describe("buildReservationAdminListQuery", () => {
  it("lists newest first with no filters", () => {
    const built = buildReservationAdminListQuery(filters(), "v4p_j");
    expect(built.listSql).toContain("LEFT JOIN `v4p_jsites1` s");
    expect(built.listSql).toContain("ORDER BY r.created_at DESC, r.id DESC");
    expect(built.listSql).not.toContain("WHERE");
    expect(built.listParams).toEqual([25, 0]);
    expect(built.countParams).toEqual([]);
  });

  it("applies every filter and leaves status out of the counters", () => {
    const built = buildReservationAdminListQuery(
      filters({
        status: "confirmed",
        payment_status: "paid",
        source: "nuitee",
        site_id: 3972,
        from: "2026-12-01",
        to: "2026-12-31",
        upcoming: true,
        today: "2026-12-04",
        limit: 10,
        offset: 20,
      }),
      "v4p_j",
    );
    expect(built.listSql).toContain(
      "WHERE r.status = ? AND r.payment_status = ? AND r.source = ? AND r.site_id = ? AND r.checkin >= ? AND r.checkin <= ? AND r.checkout >= ?",
    );
    expect(built.listParams).toEqual([
      "confirmed",
      "paid",
      "nuitee",
      3972,
      "2026-12-01",
      "2026-12-31",
      "2026-12-04",
      10,
      20,
    ]);
    expect(built.statusCountSql).not.toContain("r.status = ?");
    expect(built.statusCountParams[0]).toBe("paid");
  });

  it("searches by reservation id, email or name", () => {
    expect(
      buildReservationAdminListQuery(filters({ q: "#16" }), "v4p_j").listParams,
    ).toEqual([16, "#16", 25, 0]);
    const byEmail = buildReservationAdminListQuery(
      filters({ q: "ana_b@x.es" }),
      "v4p_j",
    );
    expect(byEmail.listSql).toContain("r.guest_email LIKE ?");
    expect(byEmail.listParams[0]).toBe(String.raw`%ana\_b@x.es%`);
    const byName = buildReservationAdminListQuery(
      filters({ q: "Mapamundi" }),
      "v4p_j",
    );
    expect(byName.listSql).toContain("s.name LIKE ?");
    expect(byName.listParams).toEqual([
      "Mapamundi",
      "%Mapamundi%",
      "%Mapamundi%",
      "%Mapamundi%",
      25,
      0,
    ]);
  });

  it("ignores upcoming without today", () => {
    const built = buildReservationAdminListQuery(
      filters({ upcoming: true }),
      "v4p_j",
    );
    expect(built.listSql).not.toContain("r.checkout >= ?");
  });
});

describe("AdminReservationListQueryDto", () => {
  it("accepts an empty GET form and parses booleans and numbers", async () => {
    const { dto, errors } = await parse({
      status: "",
      source: "",
      site_id: "",
      upcoming: "1",
      limit: "10",
      offset: "0",
    });
    expect(errors).toHaveLength(0);
    expect(dto.status).toBeUndefined();
    expect(dto.site_id).toBeUndefined();
    expect(dto.upcoming).toBe(true);
    expect(dto.limit).toBe(10);
  });

  it("rejects unknown enums, bad dates and big pages", async () => {
    const { errors } = await parse({
      status: "deleted",
      from: "04/12/2026",
      limit: "500",
    });
    expect(errors.map(error => error.property).sort()).toEqual([
      "from",
      "limit",
      "status",
    ]);
  });
});

describe("ReservationsAdminListService", () => {
  it("maps rows, totals and per-status counters", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "16",
          client_reference: "V4P-ABC",
          site_id: "3972",
          site_name: "Apartamentos Mapamundi",
          site_alias: "apartamentos-mapamundi",
          room_id: "29",
          source: "nuitee",
          user_id: "3574",
          guest_name: "Ana",
          guest_email: "ana@x.es",
          profile_name: "Ana",
          profile_email: "ana@x.es",
          checkin: "2026-12-08",
          checkout: "2026-12-09",
          guests: 2,
          pets: 1,
          status: "confirmed",
          payment_status: "paid",
          provider_status: "confirmed",
          total_cents: null,
          total: "68.03",
          currency: null,
          created_at: new Date("2026-12-04T05:18:37.000Z"),
        },
      ])
      .mockResolvedValueOnce([{ total: "1" }])
      .mockResolvedValueOnce([
        { status: "confirmed", total: "1" },
        { status: "cancelled", total: 3 },
        { status: "weird", total: 9 },
      ]);
    const service = new ReservationsAdminListService({
      query,
    } as unknown as MysqlService);

    const result = await service.list(
      { upcoming: true },
      new Date("2026-12-04T23:30:00.000Z"),
    );

    expect(result.total).toBe(1);
    expect(result.limit).toBe(25);
    expect(result.status_counts).toEqual({
      pending: 0,
      confirmed: 1,
      cancelled: 3,
      finalized: 0,
    });
    expect(result.items[0]).toMatchObject({
      id: 16,
      site_id: 3972,
      checkin: "2026-12-08",
      total_cents: 6803,
      currency: "EUR",
      created_at: "2026-12-04T05:18:37.000Z",
    });
    // 23:30 UTC = día siguiente en Madrid.
    expect(query.mock.calls[0][1]).toContain("2026-12-05");
  });

  it("todayInTimezone uses the Madrid business day", () => {
    expect(todayInTimezone(new Date("2026-12-04T23:30:00.000Z"))).toBe(
      "2026-12-05",
    );
  });
});
