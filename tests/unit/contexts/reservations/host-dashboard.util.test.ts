import type { SnapshotDog } from "@/contexts/payments/domain/reservation-snapshot";

import { describe, expect, it } from "vitest";

import {
  buildAlerts,
  buildHostDashboard,
  buildHostStats,
  buildMonth,
  buildPending,
  buildWeek,
  DASHBOARD_ALERT,
  DASHBOARD_ERROR,
  DASHBOARD_HOST_KIND,
  DASHBOARD_LEVEL,
  DASHBOARD_PENDING,
  DASHBOARD_TARGET,
  type DashboardListingInput,
  type DashboardReservationInput,
  type HostDashboardBuildInput,
  lastMonths,
  LISTING_STATUS,
  listingStatus,
  localIsoDay,
  monthRange,
  OCCUPANCY_SCOPE,
  parseDashboardMonth,
  parseStatsMonths,
  reservationHostAmounts,
} from "@/contexts/reservations/utils/host-dashboard.util";

const TODAY = "2026-11-27";

function reservation(
  overrides: Partial<DashboardReservationInput> = {},
): DashboardReservationInput {
  return {
    id: 10,
    room_id: 1,
    room_name: "Doble",
    checkin: "2026-11-27",
    checkout: "2026-11-30",
    status: "confirmed",
    payment_status: "paid",
    source: "internal",
    guest_name: "Ana",
    guests: 2,
    pets: 1,
    payout_status: null,
    total: 300,
    total_cents: 30000,
    amount_refunded: 0,
    commission_rate: 0.12,
    commission_cents: 3600,
    currency: "eur",
    can_report_no_show: false,
    cannot_host_pending: false,
    ...overrides,
  };
}

function dog(index: number, name: string | null, rank = 1): SnapshotDog {
  return {
    index,
    name: `Perro ${index}`,
    weight_kg: 10,
    is_ppp: false,
    room_id: 1,
    size: name === null ? null : { id: rank, name, slug: name, rank },
  };
}

function listing(
  overrides: Partial<DashboardListingInput> = {},
): DashboardListingInput {
  return {
    wizard_completed: true,
    site_active: true,
    wizard_step: 7,
    claim_status: null,
    claim_reject_reason: null,
    property_status: null,
    pets_changes_pending: false,
    ...overrides,
  };
}

function input(
  overrides: Partial<HostDashboardBuildInput> = {},
): HostDashboardBuildInput {
  return {
    site_id: 7,
    host_kind: DASHBOARD_HOST_KIND.BOOKING,
    today: TODAY,
    month: "2026-11",
    rooms: [
      { id: 1, is_active: true },
      { id: 2, is_active: true },
    ],
    window_reservations: [],
    month_reservations: [],
    dogs_by_reservation: new Map(),
    incidents: { open_count: 0, cannot_host_open: 0 },
    payouts_blocked: 0,
    ical: { feeds_in_error: 0, upcoming_conflicts: 0 },
    stripe: { has_account: true, can_use_reservations: true },
    listing: listing(),
    fallback_commission_rate: 0.1,
    ...overrides,
  };
}

describe("host dashboard — dates", () => {
  it("parses the month (default = month of today)", () => {
    const def = parseDashboardMonth(undefined, TODAY);
    expect(def).toEqual({
      ok: true,
      range: { month: "2026-11", from: "2026-11-01", to: "2026-11-30", days: 30 },
    });
    const feb = parseDashboardMonth("2028-02", TODAY);
    expect(feb.ok && feb.range).toEqual({
      month: "2028-02",
      from: "2028-02-01",
      to: "2028-02-29",
      days: 29,
    });
    for (const bad of ["2026-13", "2026-1", "abc", "1999-12", 202611]) {
      expect(parseDashboardMonth(bad, TODAY)).toEqual({
        ok: false,
        error: DASHBOARD_ERROR.INVALID_MONTH,
      });
    }
  });

  it("computes the local day in Europe/Madrid", () => {
    // 23:30 UTC on Nov 27 is already Nov 28 in Madrid (UTC+1).
    expect(localIsoDay(new Date("2026-11-27T23:30:00Z"))).toBe("2026-11-28");
    expect(localIsoDay(new Date("2026-11-27T10:00:00Z"))).toBe("2026-11-27");
  });

  it("lists the last N months oldest first and validates months", () => {
    expect(lastMonths("2026-02", 4)).toEqual([
      "2025-11",
      "2025-12",
      "2026-01",
      "2026-02",
    ]);
    expect(parseStatsMonths(undefined)).toEqual({ ok: true, months: 12 });
    expect(parseStatsMonths("6")).toEqual({ ok: true, months: 6 });
    expect(parseStatsMonths("0").ok).toBe(false);
    expect(parseStatsMonths("13").ok).toBe(false);
    expect(parseStatsMonths("x").ok).toBe(false);
  });
});

describe("host dashboard — week", () => {
  it("splits arrivals / departures / in-house with exclusive checkout", () => {
    const week = buildWeek(
      [
        // arriving today, leaving in 3 days
        reservation({ id: 1, checkin: "2026-11-27", checkout: "2026-11-30" }),
        // leaving today: departure, NOT in house
        reservation({ id: 2, checkin: "2026-11-24", checkout: "2026-11-27" }),
        // in house, leaves after the week
        reservation({ id: 3, checkin: "2026-11-20", checkout: "2026-12-10" }),
        // arrives on the last day of the week (today + 6)
        reservation({ id: 4, checkin: "2026-12-03", checkout: "2026-12-05" }),
        // arrives on day 8: outside the week
        reservation({ id: 5, checkin: "2026-12-04", checkout: "2026-12-06" }),
        // cancelled: ignored
        reservation({
          id: 6,
          status: "cancelled",
          checkin: "2026-11-28",
          checkout: "2026-11-29",
        }),
        // duplicated row (two queries): counted once
        reservation({ id: 1, checkin: "2026-11-27", checkout: "2026-11-30" }),
      ],
      TODAY,
      new Map(),
    );

    expect(week.from).toBe("2026-11-27");
    expect(week.to).toBe("2026-12-03");
    expect(week.arrivals.items.map(item => item.id)).toEqual([1, 4]);
    expect(week.arrivals.items[0]).toMatchObject({
      code: "RES-1",
      is_today: true,
      nights: 3,
      room_name: "Doble",
      guest_name: "Ana",
    });
    expect(week.departures.items.map(item => item.id)).toEqual([2, 1]);
    expect(week.departures.items[0].is_today).toBe(true);
    expect(week.in_house.items.map(item => item.id)).toEqual([1, 3]);
  });

  it("uses snapshot dog sizes when frozen, declared pets otherwise", () => {
    const week = buildWeek(
      [
        reservation({ id: 1, pets: 2 }),
        reservation({ id: 2, pets: 1, checkin: "2026-11-28" }),
      ],
      TODAY,
      new Map([
        [1, [dog(0, "Grande", 3), dog(1, "Pequeño", 1)]],
      ]),
    );
    expect(week.arrivals.items[0].dogs).toEqual({
      count: 2,
      sizes: [
        { name: "Pequeño", count: 1 },
        { name: "Grande", count: 1 },
      ],
      detailed: true,
    });
    expect(week.arrivals.items[1].dogs).toEqual({
      count: 1,
      sizes: [],
      detailed: false,
    });
    expect(week.dogs_arriving.count).toBe(3);
    // One reservation without sizes: the total is not fully detailed.
    expect(week.dogs_arriving.detailed).toBe(false);
  });

  it("counts a dog without size as 'Sin tamaño'", () => {
    const week = buildWeek(
      [reservation({ id: 1 })],
      TODAY,
      new Map([[1, [dog(0, null)]]]),
    );
    expect(week.arrivals.items[0].dogs.sizes).toEqual([
      { name: "Sin tamaño", count: 1 },
    ]);
  });
});

describe("host dashboard — month", () => {
  const november = monthRange("2026-11");

  it("counts nights inside the month and occupancy over active rooms", () => {
    const month = buildMonth(
      [
        // 3 nights in November (28, 29, 30); checkout Dec 1 exclusive
        reservation({ id: 1, checkin: "2026-11-28", checkout: "2026-12-01" }),
        // starts in October: only Nov 1 and 2 count; check-in not in month
        reservation({ id: 2, checkin: "2026-10-30", checkout: "2026-11-03" }),
        // checkout Nov 1: no November night
        reservation({ id: 3, checkin: "2026-10-29", checkout: "2026-11-01" }),
        // unpaid pending hold: not blocking → ignored
        reservation({
          id: 4,
          status: "pending",
          payment_status: "pending",
          checkin: "2026-11-10",
          checkout: "2026-11-12",
        }),
      ],
      november,
      [
        { id: 1, is_active: true },
        { id: 2, is_active: true },
        { id: 3, is_active: false },
      ],
      DASHBOARD_HOST_KIND.BOOKING,
      0.1,
    );
    expect(month.nights_sold).toBe(5);
    expect(month.reservations).toBe(1);
    expect(month.active_rooms).toBe(2);
    expect(month.days).toBe(30);
    // 5 / (2 × 30) = 8.33 %
    expect(month.occupancy_pct).toBe(8.3);
    expect(month.occupancy_scope).toBe(OCCUPANCY_SCOPE.ALL);
  });

  it("returns null occupancy without active rooms and caps at 100", () => {
    const none = buildMonth(
      [reservation()],
      november,
      [],
      DASHBOARD_HOST_KIND.BOOKING,
      0.1,
    );
    expect(none.occupancy_pct).toBeNull();
    const full = buildMonth(
      [
        reservation({ id: 1, checkin: "2026-11-01", checkout: "2026-12-01" }),
        reservation({ id: 2, checkin: "2026-11-01", checkout: "2026-12-01" }),
      ],
      november,
      [{ id: 1, is_active: true }],
      DASHBOARD_HOST_KIND.BOOKING,
      0.1,
    );
    expect(full.occupancy_pct).toBe(100);
  });

  it("sums host net and payout buckets for booking hosts", () => {
    const month = buildMonth(
      [
        reservation({ id: 1, payout_status: "released" }),
        reservation({
          id: 2,
          checkin: "2026-11-10",
          checkout: "2026-11-12",
          payout_status: "held",
          total: 100,
          total_cents: 10000,
          commission_cents: 1200,
        }),
        reservation({
          id: 3,
          checkin: "2026-11-15",
          checkout: "2026-11-16",
          payout_status: "blocked",
          total: 50,
          total_cents: 5000,
          commission_cents: 600,
        }),
        reservation({
          id: 4,
          checkin: "2026-11-20",
          checkout: "2026-11-21",
          payout_status: null,
          total: 80,
          total_cents: 8000,
          commission_cents: 960,
        }),
      ],
      november,
      [{ id: 1, is_active: true }],
      DASHBOARD_HOST_KIND.BOOKING,
      0.1,
    );
    expect(month.money).toEqual({
      currency: "EUR",
      gross_cents: 53000,
      host_net_cents: 26400 + 8800 + 4400 + 7040,
      payouts: {
        released: { count: 1, host_net_cents: 26400 },
        held: { count: 1, host_net_cents: 8800 },
        blocked: { count: 1, host_net_cents: 4400 },
        pending: { count: 1, host_net_cents: 7040 },
      },
    });
  });

  it("never returns money for provider hosts and labels the occupancy", () => {
    const month = buildMonth(
      [reservation({ source: "nuitee" })],
      november,
      [{ id: 1, is_active: true }],
      DASHBOARD_HOST_KIND.PROVIDER,
      0.1,
    );
    expect(month.money).toBeNull();
    expect(month.reservations).toBe(1);
    expect(month.nights_sold).toBe(3);
    expect(month.occupancy_scope).toBe(OCCUPANCY_SCOPE.V4P_ONLY);
  });

  it("applies refunds to the host amount (frozen rate on net)", () => {
    expect(
      reservationHostAmounts(
        reservation({ amount_refunded: 100, total_cents: 30000 }),
        0.1,
      ),
    ).toEqual({ gross_cents: 20000, host_net_cents: 17600 });
    // Legacy row without frozen commission → fallback rate.
    expect(
      reservationHostAmounts(
        reservation({ commission_rate: null, commission_cents: null }),
        0.1,
      ),
    ).toEqual({ gross_cents: 30000, host_net_cents: 27000 });
  });
});

describe("host dashboard — pending and alerts", () => {
  it("lists pending items; provider has no payout / cannot-host lines", () => {
    const rows = [
      reservation({ id: 1, can_report_no_show: true }),
      reservation({ id: 2, can_report_no_show: false }),
    ];
    const booking = buildPending({
      host_kind: DASHBOARD_HOST_KIND.BOOKING,
      window_reservations: rows,
      incidents: { open_count: 3, cannot_host_open: 1 },
      payouts_blocked: 2,
    });
    expect(booking).toEqual([
      { code: DASHBOARD_PENDING.OPEN_INCIDENTS, count: 3, target: "tabinc" },
      { code: DASHBOARD_PENDING.NO_SHOW_REPORTABLE, count: 1, target: "tab8" },
      { code: DASHBOARD_PENDING.PAYOUTS_BLOCKED, count: 2, target: "tab8" },
      {
        code: DASHBOARD_PENDING.CANNOT_HOST_IN_REVIEW,
        count: 1,
        target: "tabinc",
      },
    ]);
    const provider = buildPending({
      host_kind: DASHBOARD_HOST_KIND.PROVIDER,
      window_reservations: rows,
      incidents: { open_count: 0, cannot_host_open: 0 },
      payouts_blocked: 9,
    });
    expect(provider.map(item => item.code)).toEqual([
      DASHBOARD_PENDING.OPEN_INCIDENTS,
      DASHBOARD_PENDING.NO_SHOW_REPORTABLE,
    ]);
  });

  it("selects booking alerts: iCal, Stripe, listing (warnings first)", () => {
    const alerts = buildAlerts({
      host_kind: DASHBOARD_HOST_KIND.BOOKING,
      ical: { feeds_in_error: 2, upcoming_conflicts: 1 },
      stripe: { has_account: true, can_use_reservations: false },
      listing: listing({ site_active: false, wizard_completed: true }),
    });
    expect(alerts.map(item => [item.code, item.level, item.target])).toEqual([
      [DASHBOARD_ALERT.ICAL_FEED_ERROR, DASHBOARD_LEVEL.WARNING, "tabcal"],
      [DASHBOARD_ALERT.ICAL_CONFLICT, DASHBOARD_LEVEL.WARNING, "tabcal"],
      [DASHBOARD_ALERT.STRIPE_INCOMPLETE, DASHBOARD_LEVEL.WARNING, "tab8"],
      [DASHBOARD_ALERT.LISTING_IN_REVIEW, DASHBOARD_LEVEL.INFO, "wizard"],
    ]);
    expect(alerts[0].count).toBe(2);

    const missing = buildAlerts({
      host_kind: DASHBOARD_HOST_KIND.BOOKING,
      ical: null,
      stripe: { has_account: false, can_use_reservations: false },
      listing: listing(),
    });
    expect(missing.map(item => item.code)).toEqual([
      DASHBOARD_ALERT.STRIPE_MISSING,
      DASHBOARD_ALERT.LISTING_PUBLISHED,
    ]);

    const unknown = buildAlerts({
      host_kind: DASHBOARD_HOST_KIND.BOOKING,
      ical: { feeds_in_error: 0, upcoming_conflicts: 0 },
      stripe: null,
      listing: listing({ site_active: false, wizard_completed: false }),
    });
    expect(unknown.map(item => item.code)).toEqual([
      DASHBOARD_ALERT.LISTING_INCOMPLETE,
      DASHBOARD_ALERT.STRIPE_UNKNOWN,
    ]);
  });

  it("selects provider alerts: dog policy + claim status, no iCal/Stripe", () => {
    const alerts = buildAlerts({
      host_kind: DASHBOARD_HOST_KIND.PROVIDER,
      ical: { feeds_in_error: 5, upcoming_conflicts: 5 },
      stripe: { has_account: false, can_use_reservations: false },
      listing: listing({
        wizard_step: 3,
        claim_status: "claimed",
        claim_reject_reason: "Faltan fotos",
      }),
    });
    expect(alerts.map(item => [item.code, item.target, item.detail])).toEqual([
      [DASHBOARD_ALERT.DOG_POLICY_UNCONFIRMED, "tabf", null],
      [DASHBOARD_ALERT.LISTING_REJECTED, "tabf", "Faltan fotos"],
    ]);

    const published = buildAlerts({
      host_kind: DASHBOARD_HOST_KIND.PROVIDER,
      ical: null,
      stripe: null,
      listing: listing({
        wizard_step: 7,
        property_status: "active",
        claim_status: "approved",
        pets_changes_pending: true,
      }),
    });
    expect(published.map(item => item.code)).toEqual([
      DASHBOARD_ALERT.DOG_POLICY_REVIEW_PENDING,
      DASHBOARD_ALERT.LISTING_PUBLISHED,
    ]);
  });

  it("maps the listing status per host kind", () => {
    const provider = DASHBOARD_HOST_KIND.PROVIDER;
    expect(
      listingStatus(provider, listing({ claim_status: "submitted" })).status,
    ).toBe(LISTING_STATUS.IN_REVIEW);
    expect(
      listingStatus(provider, listing({ claim_status: "claimed" })).status,
    ).toBe(LISTING_STATUS.INCOMPLETE);
    expect(
      listingStatus(
        DASHBOARD_HOST_KIND.BOOKING,
        listing({ site_active: false, wizard_completed: false }),
      ).status,
    ).toBe(LISTING_STATUS.INCOMPLETE);
  });
});

describe("host dashboard — builder", () => {
  it("assembles week, month, pending, alerts and listing", () => {
    const dashboard = buildHostDashboard(
      input({
        window_reservations: [reservation({ id: 1, can_report_no_show: true })],
        month_reservations: [reservation({ id: 1 })],
      }),
    );
    expect(dashboard.site_id).toBe(7);
    expect(dashboard.week.arrivals.total).toBe(1);
    expect(dashboard.month.nights_sold).toBe(3);
    expect(dashboard.month.money?.host_net_cents).toBe(26400);
    expect(dashboard.pending[1]).toMatchObject({ count: 1 });
    expect(dashboard.alerts.map(item => item.code)).toEqual([
      DASHBOARD_ALERT.LISTING_PUBLISHED,
    ]);
    expect(dashboard.listing.status).toBe(LISTING_STATUS.PUBLISHED);
    expect(DASHBOARD_TARGET.RESERVATIONS).toBe("tab8");
  });
});

describe("host stats", () => {
  const months = ["2026-08", "2026-09", "2026-10", "2026-11"];

  it("aggregates per month with conversion rates over tracked months", () => {
    const stats = buildHostStats({
      site_id: 7,
      months,
      views: [
        { month: "2026-10", count: 200 },
        { month: "2026-11", count: 100 },
      ],
      leads: [
        { month: "2026-08", count: 4 },
        { month: "2026-10", count: 10 },
        { month: "2026-11", count: 5 },
      ],
      reservations: [
        { month: "2026-09", count: 1 },
        { month: "2026-11", count: 3 },
      ],
      tracking_since: "2026-10-15",
    });
    expect(stats.from_month).toBe("2026-08");
    expect(stats.to_month).toBe("2026-11");
    expect(stats.leads_available).toBe(true);
    expect(stats.rows).toEqual([
      {
        month: "2026-08",
        views: 0,
        leads: 4,
        reservations: 0,
        lead_rate: null,
        booking_rate: null,
        before_tracking: true,
      },
      {
        month: "2026-09",
        views: 0,
        leads: 0,
        reservations: 1,
        lead_rate: null,
        booking_rate: null,
        before_tracking: true,
      },
      {
        month: "2026-10",
        views: 200,
        leads: 10,
        reservations: 0,
        lead_rate: 5,
        booking_rate: 0,
        before_tracking: false,
      },
      {
        month: "2026-11",
        views: 100,
        leads: 5,
        reservations: 3,
        lead_rate: 5,
        booking_rate: 3,
        before_tracking: false,
      },
    ]);
    // Totals keep every lead / reservation; rates only tracked months.
    expect(stats.totals).toEqual({
      views: 300,
      leads: 19,
      reservations: 4,
      lead_rate: 5,
      booking_rate: 1,
    });
  });

  it("handles no tracking yet and unreadable leads", () => {
    const stats = buildHostStats({
      site_id: 7,
      months,
      views: [],
      leads: null,
      reservations: [{ month: "2025-01", count: 9 }],
      tracking_since: null,
    });
    expect(stats.leads_available).toBe(false);
    expect(stats.rows.every(row => row.before_tracking)).toBe(true);
    // Months outside the window are not added to the totals.
    expect(stats.totals).toEqual({
      views: 0,
      leads: 0,
      reservations: 0,
      lead_rate: null,
      booking_rate: null,
    });
  });
});
