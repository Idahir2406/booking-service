import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";

import {
  DELETION_TABLE,
  imageFiles,
  ProviderSiteDeletionService,
} from "@/contexts/providers/admin/services/provider-site-deletion.service";
import {
  LEGACY_TABLE,
  legacyTable,
} from "@/contexts/shared/legacy-db/legacy-tables";

const SITE_ID = 77;
const SITES1 = legacyTable(LEGACY_TABLE.SITES1);
const SITES2 = legacyTable(LEGACY_TABLE.SITES2);
const FAVORITES = legacyTable(LEGACY_TABLE.FAVORITES);
const LINKS = legacyTable(LEGACY_TABLE.LINKS);
const TRANSLATIONS = legacyTable(LEGACY_TABLE.TRANSLATIONS);

interface Call {
  sql: string;
  params: readonly unknown[];
  inTransaction: boolean;
}

interface FakeOptions {
  origin?: "import" | "link";
  property?: boolean;
  profileMode?: string;
  previousMode?: string;
  userId?: number | null;
  reservations?: number;
  offers?: number;
  missingTables?: string[];
}

const ALL_TABLES = [
  ...Object.values(DELETION_TABLE),
  FAVORITES,
  LINKS,
  legacyTable(LEGACY_TABLE.TRANSLATION_EVENTS),
  SITES1,
  SITES2,
  TRANSLATIONS,
];

function fake(options: FakeOptions = {}) {
  const calls: Call[] = [];
  let inTransaction = false;
  const manager = { tag: "manager" };
  const missing = new Set(options.missingTables ?? []);

  const respond = (
    sql: string,
    params: readonly unknown[],
  ): unknown[] | object => {
    const text = sql.replaceAll(/\s+/g, " ").trim();
    if (text.startsWith("SELECT TABLE_NAME")) {
      return ALL_TABLES.filter(name => !missing.has(name)).map(name => ({
        name,
      }));
    }
    if (
      text.includes("FROM `provider_properties`") &&
      text.startsWith("SELECT")
    ) {
      if (options.property === false) {
        return [];
      }
      return [
        {
          id: 5,
          provider: "nuitee",
          provider_hotel_id: "lp123",
          site_id: SITE_ID,
          content_snapshot: JSON.stringify({
            origin: options.origin ?? "import",
            previous_profile_mode: options.previousMode ?? "legacy",
          }),
        },
      ];
    }
    if (
      text.startsWith(
        `SELECT id, name, profile_mode, user_id, image1 FROM \`${SITES1}\``,
      )
    ) {
      return [
        {
          id: SITE_ID,
          name: "Hotel Perro",
          profile_mode: options.profileMode ?? "provider",
          user_id: options.userId ?? null,
          image1: "logo.jpg",
        },
      ];
    }
    if (text.startsWith("SELECT COUNT(*) AS total FROM `reservations`")) {
      return [{ total: options.reservations ?? 0 }];
    }
    if (text.startsWith("SELECT COUNT(*) AS total FROM `provider_offers`")) {
      return [{ total: options.offers ?? 0 }];
    }
    if (text.startsWith(`SELECT * FROM \`${SITES2}\``)) {
      return [
        {
          id: 1,
          idback: SITE_ID,
          image2: "b.jpg",
          image1: "a.jpg",
          image3: "",
          image10: "c.jpg",
        },
      ];
    }
    if (
      text.startsWith(
        "SELECT image1, image2, image3, image4, image5 FROM `rooms`",
      )
    ) {
      return [
        {
          image1: "room-1.jpg",
          image2: null,
          image3: "",
          image4: null,
          image5: null,
        },
        {
          image1: "room-2.jpg",
          image2: "room-3.jpg",
          image3: null,
          image4: null,
          image5: null,
        },
      ];
    }
    if (text.startsWith("DELETE") || text.startsWith("UPDATE")) {
      return { affectedRows: 1 };
    }
    void params;
    return [];
  };

  const query = vi.fn(
    (sql: string, params: readonly unknown[] = [], txManager?: unknown) => {
      calls.push({
        sql: sql.replaceAll(/\s+/g, " ").trim(),
        params,
        inTransaction: inTransaction && txManager === manager,
      });
      return Promise.resolve(respond(sql, params));
    },
  );
  const legacyDb = {
    query,
    queryOne: vi.fn(
      async (
        sql: string,
        params: readonly unknown[] = [],
        txManager?: unknown,
      ) => {
        const rows = (await query(sql, params, txManager)) as unknown[];
        return rows[0];
      },
    ),
    transaction: vi.fn(async (work: (m: unknown) => Promise<unknown>) => {
      inTransaction = true;
      try {
        return await work(manager);
      } finally {
        inTransaction = false;
      }
    }),
  };
  const service = new ProviderSiteDeletionService(legacyDb as never);
  const writes = () => calls.filter(call => /^(DELETE|UPDATE)/.test(call.sql));
  const deletedTables = () =>
    writes()
      .filter(call => call.sql.startsWith("DELETE"))
      .map(call => /^DELETE FROM `([^`]+)`/.exec(call.sql)?.[1] ?? "");
  return { service, legacyDb, calls, writes, deletedTables };
}

const ACTOR = { name: "admin" };

describe("ProviderSiteDeletionService case A (import)", () => {
  it("deletes the site and every row created for it in one transaction", async () => {
    const { service, legacyDb, writes, deletedTables } = fake();
    const result = await service.deleteSite(SITE_ID, { confirm: true }, ACTOR);

    expect(legacyDb.transaction).toHaveBeenCalledTimes(1);
    expect(writes().length).toBeGreaterThan(0);
    expect(writes().every(call => call.inTransaction)).toBe(true);

    const tables = deletedTables();
    for (const table of [
      "rooms",
      "room_extras",
      "room_board_options",
      "unit_pet_policies",
      "unit_pet_policy_zones",
      "ical_feeds",
      "ical_conflicts",
      "availability",
      "blocks",
      "site_settings",
      "faq_answers",
      "site_dog_supplies",
      "site_additional_services",
      "site_closest_services",
      "provider_host_invitations",
      "provider_properties",
      FAVORITES,
      LINKS,
      TRANSLATIONS,
      SITES2,
      SITES1,
    ]) {
      expect(tables).toContain(table);
    }
    // FK v4p_jfavorites -> v4p_jsites1 and jsites2 before jsites1.
    expect(tables.indexOf(FAVORITES)).toBeLessThan(tables.indexOf(SITES1));
    expect(tables.indexOf(SITES2)).toBeLessThan(tables.indexOf(SITES1));
    expect(tables.at(-1)).toBe(SITES1);
    // Reservations / money history are never deleted.
    expect(tables).not.toContain("reservations");
    expect(tables).not.toContain("provider_offers");
    expect(tables).not.toContain("audit_log");

    expect(result).toMatchObject({
      deleted: true,
      site_id: SITE_ID,
      origin: "import",
      site_deleted: true,
      restored_profile_mode: null,
    });
    expect(result.deleted_rows[SITES1]).toBe(1);
    expect(result.deleted_rows.provider_properties).toBe(1);
  });

  it("returns the photo file names of the jsites2 slots, jsites1.image1 and rooms", async () => {
    const { service } = fake();
    const result = await service.deleteSite(SITE_ID, { confirm: true }, ACTOR);
    expect(result.photo_files).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
    expect(result.profile_image_files).toEqual(["logo.jpg"]);
    expect(result.room_photo_files).toEqual([
      "room-1.jpg",
      "room-2.jpg",
      "room-3.jpg",
    ]);
  });

  it("deletes the v4p_jlinks row of the site URL only", async () => {
    const { service, writes } = fake();
    await service.deleteSite(SITE_ID, { confirm: true }, ACTOR);
    const link = writes().find(call =>
      call.sql.startsWith(`DELETE FROM \`${LINKS}\``),
    );
    expect(link?.params).toEqual(["v4p", "site", SITE_ID]);
  });

  it("skips tables that do not exist (e.g. provider_host_invitations)", async () => {
    const { service, deletedTables } = fake({
      missingTables: ["provider_host_invitations", FAVORITES],
    });
    await service.deleteSite(SITE_ID, { confirm: true }, ACTOR);
    expect(deletedTables()).not.toContain("provider_host_invitations");
    expect(deletedTables()).not.toContain(FAVORITES);
    expect(deletedTables()).toContain(SITES1);
  });
});

describe("ProviderSiteDeletionService case B (link)", () => {
  it("restores the previous profile_mode, keeps the site and drops only what the link added", async () => {
    const { service, writes, deletedTables } = fake({
      origin: "link",
      previousMode: "booking",
    });
    const result = await service.deleteSite(SITE_ID, { confirm: true }, ACTOR);

    const update = writes().find(call =>
      call.sql.startsWith(`UPDATE \`${SITES1}\``),
    );
    expect(update?.sql).toContain("SET profile_mode = ?");
    expect(update?.params).toEqual(["booking", SITE_ID, "v4p"]);

    const tables = deletedTables();
    expect(tables).not.toContain(SITES1);
    expect(tables).not.toContain(SITES2);
    expect(tables).not.toContain(FAVORITES);
    expect(tables).not.toContain(LINKS);
    expect(tables).not.toContain("site_settings");
    expect(tables).toContain("provider_properties");
    expect(tables).toContain("provider_host_invitations");
    const roomDelete = writes().find(call =>
      call.sql.startsWith("DELETE FROM `rooms`"),
    );
    expect(roomDelete?.sql).toContain("provider_room_id IS NOT NULL");

    expect(result).toMatchObject({
      origin: "link",
      site_deleted: false,
      restored_profile_mode: "booking",
      photo_files: [],
      profile_image_files: [],
    });
  });

  it("does not touch profile_mode when it is no longer 'provider'", async () => {
    const { service, writes } = fake({ origin: "link", profileMode: "legacy" });
    const result = await service.deleteSite(SITE_ID, { confirm: true }, ACTOR);
    expect(writes().some(call => call.sql.startsWith("UPDATE"))).toBe(false);
    expect(result.restored_profile_mode).toBeNull();
  });

  it("ignores site_claimed (the profile is never deleted)", async () => {
    const { service } = fake({ origin: "link", userId: 12 });
    await expect(
      service.deleteSite(SITE_ID, { confirm: true }, ACTOR),
    ).resolves.toMatchObject({ site_deleted: false });
  });

  it("blocks with has_reservations only for provider / provider-room reservations", async () => {
    const { service, calls } = fake({ origin: "link", reservations: 1 });
    await expect(
      service.deleteSite(SITE_ID, { confirm: true }, ACTOR),
    ).rejects.toMatchObject({ response: { code: "has_reservations" } });
    const count = calls.find(call =>
      call.sql.startsWith("SELECT COUNT(*) AS total FROM `reservations`"),
    );
    expect(count?.sql).toContain("source = ?");
    expect(count?.params).toEqual([SITE_ID, "nuitee", SITE_ID]);
  });
});

describe("ProviderSiteDeletionService safety", () => {
  it("has_reservations: any reservation of an imported site blocks, nothing is deleted", async () => {
    const { service, writes } = fake({ reservations: 2 });
    const error = await service
      .deleteSite(SITE_ID, { confirm: true }, ACTOR)
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: "has_reservations",
    });
    expect(writes()).toHaveLength(0);
  });

  it("has_reservations: provider offers of the hotel block too", async () => {
    const { service, writes } = fake({ offers: 1 });
    await expect(
      service.deleteSite(SITE_ID, { confirm: true }, ACTOR),
    ).rejects.toMatchObject({ response: { code: "has_reservations" } });
    expect(writes()).toHaveLength(0);
  });

  it("site_claimed: a claimed imported site needs confirm_claimed", async () => {
    const { service, writes } = fake({ userId: 31 });
    const error = await service
      .deleteSite(SITE_ID, { confirm: true }, ACTOR)
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: "site_claimed",
    });
    expect(writes()).toHaveLength(0);
  });

  it("site_claimed override: deletes the site but never the user profile", async () => {
    const { service, deletedTables } = fake({ userId: 31 });
    const result = await service.deleteSite(
      SITE_ID,
      { confirm: true, confirm_claimed: true },
      ACTOR,
    );
    expect(result.site_deleted).toBe(true);
    expect(deletedTables()).toContain(SITES1);
    expect(deletedTables()).not.toContain(
      legacyTable(LEGACY_TABLE.USER_PROFILES),
    );
  });

  it("requires confirm=true", async () => {
    const { service, legacyDb } = fake();
    await expect(
      service.deleteSite(SITE_ID, { confirm: false }, ACTOR),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(legacyDb.transaction).not.toHaveBeenCalled();
  });

  it("404 when the site is not linked to the provider", async () => {
    const { service, writes } = fake({ property: false });
    await expect(
      service.deleteSite(SITE_ID, { confirm: true }, ACTOR),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(writes()).toHaveLength(0);
  });
});

describe("imageFiles", () => {
  it("orders imageN numerically, skips empty and non-image columns, dedupes", () => {
    expect(
      imageFiles([
        {
          image10: "z.jpg",
          image2: "b.jpg",
          image1: " a.jpg ",
          description1_l1: "x",
        },
        { image1: "a.jpg", image3: null },
      ]),
    ).toEqual(["a.jpg", "b.jpg", "z.jpg"]);
  });
});
