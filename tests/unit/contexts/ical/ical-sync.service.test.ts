import type { IcalFeedEntity } from "@/src/contexts/ical/entities/ical-feed.entity";

import { BlocksEntity } from "@/src/contexts/blocks/entities/blocks.entity";
import { IcalFetchError } from "@/src/contexts/ical/infrastructure/ical-fetcher";
import { IcalCronsService } from "@/src/contexts/ical/services/ical-crons.service";
import { IcalSyncService } from "@/src/contexts/ical/services/ical-sync.service";

const NOW = new Date("2026-11-23T10:00:00Z");

function ics(...events: [uid: string, start: string, end: string][]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...events.flatMap(([uid, start, end]) => [
      "BEGIN:VEVENT",
      "DTSTAMP:20261101T000000Z",
      `UID:${uid}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${end}`,
      "SUMMARY:Reserved",
      "END:VEVENT",
    ]),
    "END:VCALENDAR",
  ].join("\r\n");
}

function feed(overrides: Partial<IcalFeedEntity> = {}): IcalFeedEntity {
  return {
    id: 4,
    site_id: 10,
    room_id: 20,
    label: null,
    source: "airbnb",
    url: "https://www.airbnb.es/calendar/ical/1.ics?s=secret",
    status: "active",
    last_synced_at: null,
    last_success_at: null,
    last_error: null,
    consecutive_failures: 0,
    etag: null,
    last_modified: null,
    events_count: 0,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

interface BlockRow {
  id: number;
  external_uid: string;
  start_date: string;
  end_date: string;
  summary: string | null;
}

function setup(
  options: {
    existing?: BlockRow[];
    reservations?: Record<string, unknown>[];
    knownConflicts?: Record<string, unknown>[];
  } = {},
) {
  const existing = options.existing ?? [];
  const blocksTx = {
    find: vi.fn(() => Promise.resolve(existing)),
    insert: vi.fn(() => Promise.resolve({})),
    update: vi.fn(() => Promise.resolve({})),
    softDelete: vi.fn(() => Promise.resolve({ affected: 1 })),
  };
  const feedsTx = {
    findOne: vi.fn(() => Promise.resolve(feed())),
    update: vi.fn(() => Promise.resolve({})),
  };
  const manager = {
    getRepository: (entity: unknown) =>
      entity === BlocksEntity ? blocksTx : feedsTx,
  };
  const feedRepository = {
    update: vi.fn(() => Promise.resolve({})),
    find: vi.fn(() => Promise.resolve([] as IcalFeedEntity[])),
    manager: {
      transaction: vi.fn((work: (m: unknown) => Promise<unknown>) =>
        work(manager),
      ),
    },
  };
  const blocksRepository = {
    find: vi.fn(() => Promise.resolve([] as BlockRow[])),
  };
  const conflictRepository = {
    find: vi.fn(() => Promise.resolve(options.knownConflicts ?? [])),
    insert: vi.fn(() => Promise.resolve({})),
    update: vi.fn(() => Promise.resolve({})),
  };
  const qb = {
    where: () => qb,
    andWhere: () => qb,
    getMany: vi.fn(() => Promise.resolve(options.reservations ?? [])),
  };
  const reservationRepository = { createQueryBuilder: vi.fn(() => qb) };
  const fetcher = { fetch: vi.fn() };
  const notifier = {
    notifyConflict: vi.fn(() => Promise.resolve(true)),
    notifyFeedError: vi.fn(() => Promise.resolve(true)),
  };
  const siteAudit = { record: vi.fn(() => Promise.resolve(true)) };
  const service = new IcalSyncService(
    feedRepository as never,
    blocksRepository as never,
    conflictRepository as never,
    reservationRepository as never,
    fetcher as never,
    notifier as never,
    siteAudit as never,
  );
  return {
    service,
    feedRepository,
    blocksTx,
    feedsTx,
    blocksRepository,
    conflictRepository,
    fetcher,
    notifier,
    siteAudit,
  };
}

describe("IcalSyncService", () => {
  it("inserts new events, updates moved ones and soft-deletes the gone", async () => {
    const ctx = setup({
      existing: [
        {
          id: 1,
          external_uid: "keep",
          start_date: "2026-12-01",
          end_date: "2026-12-02",
          summary: "Reserved",
        },
        {
          id: 2,
          external_uid: "moved",
          start_date: "2026-12-10",
          end_date: "2026-12-11",
          summary: "Reserved",
        },
        {
          id: 3,
          external_uid: "gone",
          start_date: "2026-12-20",
          end_date: "2026-12-21",
          summary: "Reserved",
        },
      ],
    });
    ctx.fetcher.fetch.mockResolvedValue({
      kind: "ok",
      body: ics(
        ["keep", "20261201", "20261203"],
        ["moved", "20261212", "20261215"],
        ["new", "20270101", "20270104"],
      ),
      etag: '"e1"',
      lastModified: null,
    });

    const summary = await ctx.service.syncFeed(feed(), { now: NOW });

    expect(summary).toMatchObject({
      outcome: "synced",
      inserted: 1,
      updated: 1,
      removed: 1,
      events_count: 3,
    });
    expect(ctx.blocksTx.insert).toHaveBeenCalledWith([
      expect.objectContaining({
        site_id: 10,
        room_id: 20,
        type: "external",
        reference_id: 4,
        ical_feed_id: 4,
        external_uid: "new",
        start_date: "2027-01-01",
        end_date: "2027-01-03",
      }),
    ]);
    expect(ctx.blocksTx.update).toHaveBeenCalledWith(2, {
      start_date: "2026-12-12",
      end_date: "2026-12-14",
      summary: "Reserved",
    });
    expect(ctx.blocksTx.softDelete).toHaveBeenCalledTimes(1);
    expect(ctx.feedsTx.update).toHaveBeenCalledWith(
      4,
      expect.objectContaining({
        status: "active",
        consecutive_failures: 0,
        etag: '"e1"',
        events_count: 3,
      }),
    );
    expect(ctx.siteAudit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        siteId: 10,
        action: "site.ical_synced",
        source: "ical_sync",
      }),
    );
  });

  it("a failed download never touches the existing blocks", async () => {
    const ctx = setup();
    ctx.fetcher.fetch.mockRejectedValue(new IcalFetchError("timeout"));

    const summary = await ctx.service.syncFeed(
      feed({ consecutive_failures: 1 }),
      { now: NOW },
    );

    expect(summary.outcome).toBe("failed");
    expect(ctx.feedRepository.manager.transaction).not.toHaveBeenCalled();
    expect(ctx.blocksTx.softDelete).not.toHaveBeenCalled();
    expect(ctx.feedRepository.update).toHaveBeenCalledWith(4, {
      last_synced_at: NOW,
      last_error: expect.stringContaining("tardó") as unknown,
      consecutive_failures: 2,
    });
    expect(ctx.notifier.notifyFeedError).not.toHaveBeenCalled();
  });

  it("a body that is not iCal is a failure too (blocks kept)", async () => {
    const ctx = setup();
    ctx.fetcher.fetch.mockResolvedValue({
      kind: "ok",
      body: "<html>Sign in</html>",
      etag: null,
      lastModified: null,
    });
    const summary = await ctx.service.syncFeed(feed(), { now: NOW });
    expect(summary.outcome).toBe("failed");
    expect(ctx.feedRepository.manager.transaction).not.toHaveBeenCalled();
  });

  it("the 5th failure in a row moves the feed to error and emails the host", async () => {
    const ctx = setup();
    ctx.fetcher.fetch.mockRejectedValue(new IcalFetchError("http_status"));

    await ctx.service.syncFeed(feed({ consecutive_failures: 4 }), { now: NOW });

    expect(ctx.feedRepository.update).toHaveBeenCalledWith(
      4,
      expect.objectContaining({ status: "error", consecutive_failures: 5 }),
    );
    expect(ctx.notifier.notifyFeedError).toHaveBeenCalledTimes(1);

    // Already in error: no second email.
    ctx.notifier.notifyFeedError.mockClear();
    await ctx.service.syncFeed(
      feed({ status: "error", consecutive_failures: 5 }),
      { now: NOW },
    );
    expect(ctx.notifier.notifyFeedError).not.toHaveBeenCalled();
  });

  it("304 only refreshes the feed timestamps", async () => {
    const ctx = setup();
    ctx.fetcher.fetch.mockResolvedValue({ kind: "not_modified" });
    const summary = await ctx.service.syncFeed(
      feed({ etag: '"e1"', events_count: 3 }),
      { now: NOW },
    );
    expect(summary).toMatchObject({ outcome: "not_modified", events_count: 3 });
    expect(ctx.feedRepository.manager.transaction).not.toHaveBeenCalled();
    expect(ctx.fetcher.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ etag: '"e1"' }),
    );
  });

  it("an overlap with a v4p reservation is recorded and emailed once", async () => {
    const block = {
      id: 7,
      external_uid: "clash",
      start_date: "2026-12-05",
      end_date: "2026-12-06",
      summary: "Reserved",
    };
    const reservations = [
      {
        id: 99,
        source: "web",
        status: "confirmed",
        payment_status: "paid",
        checkin: "2026-12-06",
        checkout: "2026-12-08",
      },
      // Pending unpaid reservation: does not hold nights -> no conflict
      {
        id: 100,
        source: "web",
        status: "pending",
        payment_status: "pending",
        checkin: "2026-12-05",
        checkout: "2026-12-06",
      },
    ];
    const first = setup({ reservations });
    first.blocksRepository.find.mockResolvedValue([block]);

    expect(await first.service.detectConflicts(feed(), NOW)).toBe(1);
    expect(first.conflictRepository.insert).toHaveBeenCalledWith({
      feed_id: 4,
      external_uid: "clash",
      reservation_id: 99,
      notified_at: null,
    });
    expect(first.notifier.notifyConflict).toHaveBeenCalledTimes(1);
    expect(first.conflictRepository.update).toHaveBeenCalledWith(
      { feed_id: 4, external_uid: "clash", reservation_id: 99 },
      { notified_at: NOW },
    );

    // Next sync: the conflict is already known -> no new email.
    const second = setup({
      reservations,
      knownConflicts: [{ external_uid: "clash", reservation_id: 99 }],
    });
    second.blocksRepository.find.mockResolvedValue([block]);
    expect(await second.service.detectConflicts(feed(), NOW)).toBe(0);
    expect(second.conflictRepository.insert).not.toHaveBeenCalled();
    expect(second.notifier.notifyConflict).not.toHaveBeenCalled();
  });

  it("concurrent syncs of the same feed share one run", async () => {
    const ctx = setup();
    ctx.fetcher.fetch.mockResolvedValue({ kind: "not_modified" });
    const [left, right] = await Promise.all([
      ctx.service.syncFeed(feed(), { now: NOW }),
      ctx.service.syncFeed(feed(), { now: NOW }),
    ]);
    expect(left).toBe(right);
    expect(ctx.fetcher.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("IcalCronsService.syncRoomIfStale (pre-checkout)", () => {
  it("syncs only feeds older than 10 min and never throws", async () => {
    const stale = feed({
      id: 1,
      last_synced_at: new Date(NOW.getTime() - 11 * 60_000),
    });
    const fresh = feed({
      id: 2,
      last_synced_at: new Date(NOW.getTime() - 2 * 60_000),
    });
    const repository = { find: vi.fn(() => Promise.resolve([stale, fresh])) };
    const sync = {
      syncFeed: vi.fn(() => Promise.reject(new Error("boom"))),
    };
    const crons = new IcalCronsService(repository as never, sync as never);

    await expect(crons.syncRoomIfStale(10, 20, NOW)).resolves.toBeUndefined();
    expect(sync.syncFeed).toHaveBeenCalledTimes(1);
    expect(sync.syncFeed).toHaveBeenCalledWith(stale, {
      timeoutMs: 5000,
      now: NOW,
    });
  });
});
