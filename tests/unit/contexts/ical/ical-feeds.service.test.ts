import type { Mock } from "vitest";

import { ConflictException, HttpException } from "@nestjs/common";

import { IcalParseError } from "@/src/contexts/ical/domain/ical-parser";
import { IcalExportService } from "@/src/contexts/ical/services/ical-export.service";
import { IcalFeedsService } from "@/src/contexts/ical/services/ical-feeds.service";

const NOW = new Date("2026-11-23T10:00:00Z");
const TOKEN = "A".repeat(43);

function setup(profileMode: string | null = "booking") {
  const feedRepository = {
    find: vi.fn(() => Promise.resolve([] as unknown[])),
    findOne: vi.fn(() => Promise.resolve(null as unknown)),
    create: vi.fn((value: unknown) => value),
    save: vi.fn((value: Record<string, unknown>) =>
      Promise.resolve({ id: 1, ...value }),
    ),
    update: vi.fn(() => Promise.resolve({})),
  };
  const roomQb = {
    addSelect: () => roomQb,
    where: () => roomQb,
    andWhere: () => roomQb,
    orderBy: () => roomQb,
    addOrderBy: () => roomQb,
    getMany: vi.fn(() =>
      Promise.resolve([
        {
          id: 20,
          site_id: 10,
          name: "Suite",
          is_active: true,
          ical_export_token: TOKEN,
        },
      ]),
    ),
    getOne: vi.fn(() => Promise.resolve(null)),
  };
  const roomRepository = {
    findOne: vi.fn(() =>
      Promise.resolve({ id: 20, site_id: 10, provider_room_id: null }),
    ),
    update: vi.fn(() => Promise.resolve({})),
    createQueryBuilder: vi.fn(() => roomQb),
  };
  const sync = {
    fetchAndParse: vi.fn(),
    syncFeed: vi.fn(() => Promise.resolve({ outcome: "synced" })),
  };
  const notifier = {
    loadSite: vi.fn(() =>
      Promise.resolve({
        id: 10,
        name: "Casa",
        email: "h@x.es",
        profile_mode: profileMode,
      }),
    ),
  };
  const siteAudit = { record: vi.fn(() => Promise.resolve(true)) };
  const service = new IcalFeedsService(
    feedRepository as never,
    {} as never,
    roomRepository as never,
    sync as never,
    notifier as never,
    siteAudit as never,
  );
  return { service, feedRepository, roomRepository, sync };
}

async function codeOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return {
        status: error.getStatus(),
        code: (error.getResponse() as { code?: string }).code,
      };
    }
    throw error;
  }
  return null;
}

describe("IcalFeedsService", () => {
  it("answers 409 provider_managed on every route for provider sites", async () => {
    const { service, sync, feedRepository } = setup("provider");
    const calls: (() => Promise<unknown>)[] = [
      () => service.listRooms(10),
      () =>
        service.addFeed(
          10,
          20,
          {
            url: "https://www.airbnb.es/calendar/ical/1.ics",
            source: "airbnb",
          },
          null,
        ),
      () => service.updateFeed(10, 1, { label: "x" }, null),
      () => service.deleteFeed(10, 1, null),
      () => service.syncNow(10, 1),
      () => service.rotateExportToken(10, 20, null),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toBeInstanceOf(ConflictException);
      expect(await codeOf(call())).toEqual({
        status: 409,
        code: "provider_managed",
      });
    }
    expect(sync.fetchAndParse).not.toHaveBeenCalled();
    expect(feedRepository.save).not.toHaveBeenCalled();
  });

  it("does not save a feed that can not be read as iCal", async () => {
    const { service, sync, feedRepository } = setup();
    sync.fetchAndParse.mockRejectedValue(
      new IcalParseError("El contenido no es un calendario iCal."),
    );
    expect(
      await codeOf(
        service.addFeed(
          10,
          20,
          { url: "https://example.com/not-ical", source: "other" },
          null,
          NOW,
        ),
      ),
    ).toEqual({ status: 422, code: "ical_unreadable" });
    expect(feedRepository.save).not.toHaveBeenCalled();
  });

  it("rejects a private URL before downloading anything", async () => {
    const { service, sync } = setup();
    expect(
      await codeOf(
        service.addFeed(
          10,
          20,
          { url: "http://localhost:3000/x.ics", source: "other" },
          null,
        ),
      ),
    ).toEqual({ status: 422, code: "ical_invalid_url" });
    expect(sync.fetchAndParse).not.toHaveBeenCalled();
  });

  it("limits feeds per room to 5", async () => {
    const { service, feedRepository } = setup();
    feedRepository.find.mockResolvedValue(
      Array.from({ length: 5 }, (_, index) => ({
        id: index,
        url: `https://a.es/${index}`,
      })),
    );
    expect(
      await codeOf(
        service.addFeed(
          10,
          20,
          { url: "https://b.es/x.ics", source: "other" },
          null,
        ),
      ),
    ).toEqual({ status: 409, code: "ical_feed_limit" });
  });

  it("saves a readable feed and applies the first sync without a 2nd download", async () => {
    const { service, sync, feedRepository } = setup();
    const fetched = { kind: "ok", events: [], etag: null, lastModified: null };
    sync.fetchAndParse.mockResolvedValue(fetched);
    const result = await service.addFeed(
      10,
      20,
      {
        url: "https://www.airbnb.es/calendar/ical/123.ics?s=SECRET",
        source: "airbnb",
        label: "  Airbnb  principal ",
      },
      null,
      NOW,
    );
    expect(feedRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        site_id: 10,
        room_id: 20,
        label: "Airbnb principal",
      }),
    );
    expect(sync.syncFeed).toHaveBeenCalledWith(expect.anything(), {
      now: NOW,
      prefetched: fetched,
    });
    expect(result.feed.url_masked).toBe("https://www.airbnb.es/calendar/…");
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("room of another site is a 404", async () => {
    const { service, roomRepository } = setup();
    roomRepository.findOne.mockResolvedValue(null as never);
    expect(await codeOf(service.rotateExportToken(10, 99, null))).toEqual({
      status: 404,
      code: undefined,
    });
  });

  it("'Sincronizar ahora' at most once per minute", async () => {
    const { service, feedRepository } = setup();
    feedRepository.findOne.mockResolvedValue({
      id: 1,
      site_id: 10,
      room_id: 20,
      url: "https://a.es/x.ics",
      last_synced_at: new Date(NOW.getTime() - 30_000),
    });
    expect(await codeOf(service.syncNow(10, 1, NOW))).toEqual({
      status: 429,
      code: "ical_sync_too_soon",
    });
  });

  it("lists rooms with export link and masked feeds", async () => {
    const { service, feedRepository } = setup();
    feedRepository.find.mockResolvedValue([
      {
        id: 3,
        room_id: 20,
        site_id: 10,
        source: "booking",
        status: "active",
        url: "https://admin.booking.com/hotel/hoteladmin/ical.html?t=TOKEN123",
        consecutive_failures: 0,
        events_count: 2,
        last_synced_at: NOW,
      },
    ]);
    const rooms = await service.listRooms(10);
    expect(rooms).toEqual([
      expect.objectContaining({
        room_id: 20,
        room_name: "Suite",
        export_path: `/v1/ical/rooms/20/${TOKEN}.ics`,
        feeds: [
          expect.objectContaining({
            id: 3,
            url_masked: "https://admin.booking.com/hotel/…",
            events_count: 2,
            last_synced_at: NOW.toISOString(),
          }),
        ],
      }),
    ]);
    expect(JSON.stringify(rooms)).not.toContain("TOKEN123");
  });
});

interface FakeQueryBuilder {
  addSelect: () => FakeQueryBuilder;
  where: () => FakeQueryBuilder;
  andWhere: Mock<unknown[], FakeQueryBuilder>;
  getMany: () => Promise<unknown[]>;
  getOne: () => Promise<unknown>;
}

function fakeQb(rows: unknown[], one: unknown = null): FakeQueryBuilder {
  const builder: FakeQueryBuilder = {
    addSelect: (): FakeQueryBuilder => builder,
    where: (): FakeQueryBuilder => builder,
    andWhere: vi.fn((): FakeQueryBuilder => builder),
    getMany: () => Promise.resolve(rows),
    getOne: () => Promise.resolve(one),
  };
  return builder;
}

function exportSetup(room: Record<string, unknown> | null) {
  const roomQb = fakeQb([], room);
  const reservationQb = fakeQb([
    {
      id: 1,
      source: "web",
      status: "confirmed",
      payment_status: "paid",
      checkin: "2026-12-01",
      checkout: "2026-12-03",
      guest_name: "María Secreta",
      guest_email: "maria@secret.es",
    },
    {
      id: 2,
      source: "web",
      status: "pending",
      payment_status: "pending",
      checkin: "2026-12-10",
      checkout: "2026-12-12",
      guest_name: "Pendiente",
    },
    {
      id: 3,
      source: "nuitee",
      status: "confirmed",
      payment_status: "paid",
      checkin: "2026-12-20",
      checkout: "2026-12-22",
    },
  ]);
  const blockQb = fakeQb([
    {
      id: 5,
      type: "manual_block",
      start_date: "2027-01-01",
      end_date: "2027-01-02",
    },
    {
      id: 6,
      type: "external",
      start_date: "2027-02-01",
      end_date: "2027-02-02",
    },
  ]);
  const availabilityQb = fakeQb([
    { date: "2027-03-01", is_available: false },
    { date: "2027-03-02", is_available: false },
  ]);
  const service = new IcalExportService(
    { createQueryBuilder: () => roomQb } as never,
    { createQueryBuilder: () => reservationQb } as never,
    { createQueryBuilder: () => blockQb } as never,
    { createQueryBuilder: () => availabilityQb } as never,
  );
  return { service, blockQb };
}

describe("IcalExportService", () => {
  it("404 (null) for a wrong or malformed token", async () => {
    const { service } = exportSetup({
      id: 20,
      site_id: 10,
      ical_export_token: TOKEN,
    });
    expect(await service.renderRoom(20, "B".repeat(43), NOW)).toBeNull();
    expect(await service.renderRoom(20, "short", NOW)).toBeNull();
    const none = exportSetup(null);
    expect(await none.service.renderRoom(20, TOKEN, NOW)).toBeNull();
  });

  it("exports blocking reservations, manual blocks and closed nights only", async () => {
    const { service, blockQb } = exportSetup({
      id: 20,
      site_id: 10,
      provider_room_id: null,
      ical_export_token: TOKEN,
    });
    const file = await service.renderRoom(20, TOKEN, NOW);
    expect(file?.etag).toMatch(/^"[\da-f]{32}"$/);
    const body = file?.body ?? "";
    expect(body).toContain("UID:v4p-res-1@viajes4patas.com");
    expect(body).not.toContain("v4p-res-2@"); // pending, holds nothing
    expect(body).not.toContain("v4p-res-3@"); // provider reservation
    expect(body).toContain("UID:v4p-block-5@viajes4patas.com");
    expect(body).not.toContain("v4p-block-6@"); // external: never echoed
    expect(body).toContain(
      "DTSTART;VALUE=DATE:20270301\r\nDTEND;VALUE=DATE:20270303",
    );
    expect(body).not.toContain("María");
    expect(body).not.toContain("secret.es");
    expect(blockQb.andWhere).toHaveBeenCalledWith("b.type IN (:...types)", {
      types: ["maintenance", "manual_block"],
    });
  });
});
