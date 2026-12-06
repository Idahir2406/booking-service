import { SiteApprovalsService } from "@/src/contexts/site-wizard/services/site-approvals.service";
import {
  entersReviewOnPublish,
  matchesReviewFilter,
  normalizeReviewRejectReason,
  parseOptionalSiteId,
  parseReviewFilter,
  providerReviewState,
  reviewCounters,
  type SiteReviewItem,
  sortReviewQueue,
} from "@/src/contexts/site-wizard/utils/site-approval.utils";

function item(partial: Partial<SiteReviewItem>): SiteReviewItem {
  return {
    site_id: 1,
    site_name: "Casa",
    site_alias: "casa",
    host_email: "host@example.com",
    source: "booking",
    kind: "initial",
    status: "submitted",
    submitted_at: null,
    reviewed_at: null,
    reviewed_by: null,
    reject_reason: null,
    active: false,
    ...partial,
  };
}

describe("site approval utils", () => {
  it("parses the queue filter (default pending, unknown -> null)", () => {
    expect(parseReviewFilter()).toBe("pending");
    expect(parseReviewFilter("")).toBe("pending");
    expect(parseReviewFilter("all")).toBe("all");
    expect(parseReviewFilter("rejected")).toBe("rejected");
    expect(parseReviewFilter("drop table")).toBeNull();
  });

  it("parses an optional site id", () => {
    expect(parseOptionalSiteId("42")).toBe(42);
    expect(parseOptionalSiteId(" 7 ")).toBe(7);
    expect(parseOptionalSiteId("0")).toBeNull();
    expect(parseOptionalSiteId("1e3")).toBeNull();
    expect(parseOptionalSiteId()).toBeNull();
  });

  it("validates the rejection reason (5-2000 chars, trimmed)", () => {
    expect(normalizeReviewRejectReason("  Faltan fotos  ")).toBe(
      "Faltan fotos",
    );
    expect(normalizeReviewRejectReason("mal")).toBeNull();
    expect(normalizeReviewRejectReason("x".repeat(2001))).toBeNull();
    expect(normalizeReviewRejectReason(42)).toBeNull();
  });

  it("maps provider claims into the queue", () => {
    expect(
      providerReviewState({
        invitationStatus: "submitted",
        rejectReason: null,
        petsChangesPending: false,
      }),
    ).toEqual({ status: "submitted", kind: "initial" });
    expect(
      providerReviewState({
        invitationStatus: "approved",
        rejectReason: null,
        petsChangesPending: true,
      }),
    ).toEqual({ status: "submitted", kind: "pets_change" });
    expect(
      providerReviewState({
        invitationStatus: "claimed",
        rejectReason: "Faltan fotos",
        petsChangesPending: false,
      }),
    ).toEqual({ status: "rejected", kind: "initial" });
    expect(
      providerReviewState({
        invitationStatus: "claimed",
        rejectReason: null,
        petsChangesPending: false,
      }),
    ).toBeNull();
    expect(
      providerReviewState({
        invitationStatus: "invited",
        rejectReason: null,
        petsChangesPending: false,
      }),
    ).toBeNull();
    expect(
      providerReviewState({
        invitationStatus: "approved",
        rejectReason: null,
        petsChangesPending: false,
      }),
    ).toEqual({ status: "approved", kind: "initial" });
  });

  it("filters and counts by status", () => {
    expect(matchesReviewFilter("submitted", "pending")).toBe(true);
    expect(matchesReviewFilter("approved", "pending")).toBe(false);
    expect(matchesReviewFilter("rejected", "all")).toBe(true);
    expect(
      reviewCounters([
        item({ status: "submitted" }),
        item({ status: "rejected" }),
        item({ status: "approved" }),
        item({ status: "submitted" }),
      ]),
    ).toEqual({ pending: 2, rejected: 1, approved: 1 });
  });

  it("orders pending first (oldest first), then latest decisions", () => {
    const sorted = sortReviewQueue([
      item({
        site_id: 1,
        status: "approved",
        reviewed_at: "2026-12-01T10:00:00Z",
      }),
      item({
        site_id: 2,
        status: "submitted",
        submitted_at: "2026-12-03T10:00:00Z",
      }),
      item({
        site_id: 3,
        status: "submitted",
        submitted_at: "2026-12-02T10:00:00Z",
      }),
      item({
        site_id: 4,
        status: "rejected",
        reviewed_at: "2026-12-04T10:00:00Z",
      }),
    ]);
    expect(sorted.map(i => i.site_id)).toEqual([3, 2, 4, 1]);
  });

  it("only never-submitted or rejected listings re-enter review on publish", () => {
    expect(entersReviewOnPublish(null)).toBe(true);
    expect(entersReviewOnPublish("rejected")).toBe(true);
    expect(entersReviewOnPublish("submitted")).toBe(false);
    expect(entersReviewOnPublish("approved")).toBe(false);
  });
});

const SITE_ID = 3985;

interface FakeState {
  review_status: string | null;
  active: string;
  email: string | null;
  canPublish: boolean;
}

function setup(initial: Partial<FakeState> = {}, stripeCanCharge?: boolean) {
  const state: FakeState = {
    review_status: "submitted",
    active: "N",
    email: "host@example.com",
    canPublish: true,
    ...initial,
  };
  const legacyQuery = vi.fn((sql: string, params?: unknown[]) => {
    if (sql.includes("FROM site_settings ss")) {
      return Promise.resolve(
        state.review_status === null
          ? []
          : [
              {
                site_id: SITE_ID,
                review_status: state.review_status,
                wizard_completed_at: "2026-12-05T10:00:00Z",
                reviewed_at: null,
                reviewed_by: null,
                reject_reason: null,
                name: "Casa Rural El Pinar",
                alias_l1: "casa-rural-el-pinar",
                email: state.email,
                active: state.active,
                user_id: 9,
              },
            ],
      );
    }
    if (sql.includes("FROM provider_properties")) {
      return Promise.resolve([]);
    }
    if (sql.startsWith("UPDATE")) {
      state.active = String(params?.[0] ?? "S");
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  });
  const legacyDb = {
    query: legacyQuery,
    queryOne: vi.fn(() => Promise.resolve({ user_id: 9 })),
  };
  const settingsQuery = vi.fn((sql: string, params: unknown[]) => {
    if (
      sql.includes("UPDATE site_settings") &&
      state.review_status === "submitted"
    ) {
      state.review_status = String(params[0]);
      return Promise.resolve({ affectedRows: 1 });
    }
    return Promise.resolve({ affectedRows: 0 });
  });
  const manager = { query: settingsQuery };
  const repository = {
    manager: {
      query: settingsQuery,
      transaction: vi.fn((fn: (m: unknown) => Promise<unknown>) => fn(manager)),
    },
  };
  const reviewWizard = {
    get: vi.fn(() =>
      Promise.resolve({
        can_publish: state.canPublish,
        missing_required: state.canPublish
          ? []
          : [{ key: "stripe", step: 6, label: "Cobros" }],
        completeness: { percent: state.canPublish ? 100 : 80, items: [] },
      }),
    ),
  };
  const notifier = {
    notifyApproved: vi.fn(() => Promise.resolve(true)),
    notifyRejected: vi.fn(() => Promise.resolve(true)),
  };
  const audit = { record: vi.fn(() => Promise.resolve(true)) };
  const service = new SiteApprovalsService(
    legacyDb as never,
    reviewWizard as never,
    notifier as never,
    audit as never,
    repository as never,
    stripeCanCharge === undefined
      ? undefined
      : ({
          getConnectStatus: vi.fn(() =>
            Promise.resolve({ can_use_reservations: stripeCanCharge }),
          ),
        } as never),
  );
  return { service, state, notifier, audit, legacyQuery };
}

describe("SiteApprovalsService (booking listings)", () => {
  it("approve keeps the listing hidden while the host's Stripe cannot charge", async () => {
    const ctx = setup({}, false);
    await ctx.service.approve(SITE_ID, { name: "irving" });
    expect(ctx.state.review_status).toBe("approved");
    expect(ctx.state.active).toBe("N");
  });

  it("approve publishes when the host's Stripe can charge", async () => {
    const ctx = setup({}, true);
    await ctx.service.approve(SITE_ID, { name: "irving" });
    expect(ctx.state.active).toBe("S");
  });

  it("approve publishes the listing, audits and emails the host", async () => {
    const ctx = setup();
    const detail = await ctx.service.approve(SITE_ID, { name: "irving" });
    expect(ctx.state.review_status).toBe("approved");
    expect(ctx.state.active).toBe("S");
    expect(ctx.legacyQuery).toHaveBeenCalledWith(
      expect.stringContaining("SET active = ?"),
      ["S", SITE_ID, "v4p"],
      expect.anything(),
    );
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "site.review_approved" }),
    );
    expect(ctx.notifier.notifyApproved).toHaveBeenCalledWith({
      siteId: SITE_ID,
      to: "host@example.com",
      siteName: "Casa Rural El Pinar",
    });
    expect(detail.item.status).toBe("approved");
  });

  it("approve refuses an incomplete listing (409 incomplete) and changes nothing", async () => {
    const ctx = setup({ canPublish: false });
    await expect(ctx.service.approve(SITE_ID, null)).rejects.toMatchObject({
      response: { code: "incomplete" },
    });
    expect(ctx.state.review_status).toBe("submitted");
    expect(ctx.state.active).toBe("N");
    expect(ctx.notifier.notifyApproved).not.toHaveBeenCalled();
  });

  it("approve / reject need a pending submission (409 not_submitted)", async () => {
    const ctx = setup({ review_status: "approved" });
    await expect(ctx.service.approve(SITE_ID, null)).rejects.toMatchObject({
      response: { code: "not_submitted" },
    });
    await expect(
      ctx.service.reject(SITE_ID, { reason: "Faltan fotos" }, null),
    ).rejects.toMatchObject({ response: { code: "not_submitted" } });
  });

  it("reject stores the reason, keeps the listing hidden and emails the host", async () => {
    const ctx = setup();
    await ctx.service.reject(
      SITE_ID,
      { reason: "  Faltan fotos del baño  " },
      { name: "irving" },
    );
    expect(ctx.state.review_status).toBe("rejected");
    expect(ctx.state.active).toBe("N");
    expect(ctx.notifier.notifyRejected).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "Faltan fotos del baño",
        to: "host@example.com",
      }),
    );
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "site.review_rejected" }),
    );
  });

  it("reject validates the reason before touching anything (400 invalid_reason)", async () => {
    const ctx = setup();
    await expect(
      ctx.service.reject(SITE_ID, { reason: "no" }, null),
    ).rejects.toMatchObject({ response: { code: "invalid_reason" } });
    expect(ctx.state.review_status).toBe("submitted");
  });

  it("unknown site -> 404 site_not_found", async () => {
    const ctx = setup({ review_status: null });
    await expect(ctx.service.approve(SITE_ID, null)).rejects.toMatchObject({
      response: { code: "site_not_found" },
    });
  });

  it("queue rejects an unknown filter (400 invalid_filter)", async () => {
    const ctx = setup();
    await expect(ctx.service.queue({ status: "nope" })).rejects.toMatchObject({
      response: { code: "invalid_filter" },
    });
  });

  it("queue with ?site_id= shows that site whatever its status", async () => {
    const ctx = setup({ review_status: "approved", active: "S" });
    const pending = await ctx.service.queue({});
    expect(pending.items).toHaveLength(0);
    expect(pending.counters.approved).toBe(1);
    const bySite = await ctx.service.queue({ site_id: String(SITE_ID) });
    expect(bySite.items.map(i => i.site_id)).toEqual([SITE_ID]);
  });
});
