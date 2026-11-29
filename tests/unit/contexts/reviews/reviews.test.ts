import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { vi } from "vitest";

import { FakeEntityStore } from "@/tests/utils/fake-entity-store";

import { ReservationSnapshotEntity } from "@/src/contexts/payments/entities/reservation-snapshot.entity";
import { ReservationEntity } from "@/src/contexts/reservations/entities/reservation.entity";
import { ReservationEventEntity } from "@/src/contexts/reservations/entities/reservation-event.entity";
import {
  buildPending,
  DASHBOARD_PENDING,
  DASHBOARD_TARGET,
} from "@/src/contexts/reservations/utils/host-dashboard.util";
import {
  REVIEW_ADMIN_FILTER,
  REVIEW_ERROR,
  REVIEW_HOST_FILTER,
  REVIEW_INELIGIBLE,
  REVIEW_REPORT_STATUS,
  REVIEW_STATUS,
} from "@/src/contexts/reviews/domain/review.constants";
import { CreateReviewDto } from "@/src/contexts/reviews/dto/review.dto";
import { ReviewRequestEntity } from "@/src/contexts/reviews/entities/review-request.entity";
import { SiteReviewEntity } from "@/src/contexts/reviews/entities/site-review.entity";
import { SiteReviewReportEntity } from "@/src/contexts/reviews/entities/site-review-report.entity";
import { SiteReviewStatsEntity } from "@/src/contexts/reviews/entities/site-review-stats.entity";
import { ReviewCronsService } from "@/src/contexts/reviews/services/review-crons.service";
import { ReviewStatsService } from "@/src/contexts/reviews/services/review-stats.service";
import { ReviewsAdminService } from "@/src/contexts/reviews/services/reviews-admin.service";
import { ReviewsService } from "@/src/contexts/reviews/services/reviews.service";
import {
  buildReviewEmail,
  REVIEW_EMAIL,
} from "@/src/contexts/reviews/utils/review-email.util";
import {
  computeReviewStats,
  evaluateReviewEligibility,
  type ReviewableReservation,
  reviewAuthorDisplay,
  reviewDogSummary,
  shouldInvite,
  shouldRemind,
  validateReport,
  validateReviewInput,
} from "@/src/contexts/reviews/utils/review-rules.util";
import { pageOf } from "@/src/contexts/reviews/utils/review-view.util";

const TRAVELER = 10;
const OTHER_USER = 11;
const SITE = 42;
const OTHER_SITE = 43;
/** 12:00 Madrid on 2099-08-12. */
const NOW = new Date("2099-08-12T10:00:00.000Z");
const TODAY = "2099-08-12";
const BODY =
  "Nos trataron genial a nosotros y a Luna, con cama para perros y cuencos.";

const RATINGS = {
  rating_overall: 5,
  rating_dog_treatment: 5,
  rating_dog_facilities: 4,
  rating_cleanliness: 4,
  rating_location: 3,
  rating_value: 4,
};

function reservation(
  overrides: Partial<ReviewableReservation> = {},
): ReviewableReservation {
  return {
    id: 1,
    user_id: TRAVELER,
    site_id: SITE,
    status: "finalized",
    payment_status: "paid",
    checkin: "2099-08-08",
    checkout: "2099-08-10",
    ...overrides,
  };
}

function eligibility(
  overrides: Partial<ReviewableReservation> = {},
  extra: { today?: string; hasReview?: boolean; noShow?: boolean; user?: number } = {},
) {
  return evaluateReviewEligibility({
    reservation: reservation(overrides),
    userId: extra.user ?? TRAVELER,
    today: extra.today ?? TODAY,
    hasReview: extra.hasReview ?? false,
    noShowConfirmed: extra.noShow ?? false,
  });
}

const createFixture = () => {
  const store = new FakeEntityStore();
  const repo = (entity: abstract new () => object) =>
    store.repository(entity) as never;
  const directory = {
    profiles: vi.fn(() => Promise.resolve(new Map())),
    profile: vi.fn(() =>
      Promise.resolve({ id: TRAVELER, name: "maría garcía lópez", email: "maria@example.com" }),
    ),
    sites: vi.fn((ids: number[]) =>
      Promise.resolve(
        new Map(ids.map(id => [id, { id, name: `Casa ${id}`, poblacio: "" }])),
      ),
    ),
    site: vi.fn((id: number) =>
      Promise.resolve({ id, name: `Casa ${id}`, poblacio: "" }),
    ),
  };
  const notifications = {
    notifyNewReview: vi.fn(() => Promise.resolve()),
    notifyReply: vi.fn(() => Promise.resolve()),
    notifyReport: vi.fn(() => Promise.resolve()),
    travelerEmail: vi.fn(() => Promise.resolve("maria@example.com")),
    sendInvitation: vi.fn(() => Promise.resolve(true)),
  };
  const stats = new ReviewStatsService(
    repo(SiteReviewEntity),
    repo(SiteReviewStatsEntity),
  );
  const reviews = new ReviewsService(
    repo(SiteReviewEntity),
    repo(SiteReviewReportEntity),
    repo(ReservationEntity),
    repo(ReservationEventEntity),
    repo(ReservationSnapshotEntity),
    stats,
    directory as never,
    notifications as never,
  );
  const admin = new ReviewsAdminService(
    repo(SiteReviewEntity),
    repo(SiteReviewReportEntity),
    stats,
    directory as never,
  );
  const crons = new ReviewCronsService(
    repo(ReservationEntity),
    repo(ReviewRequestEntity),
    reviews,
    notifications as never,
    directory as never,
  );
  const addReservation = async (overrides: Record<string, unknown> = {}) => {
    const saved = (await store.repository(ReservationEntity).save({
      site_id: SITE,
      room_id: 1,
      source: "internal",
      user_id: TRAVELER,
      guest_name: "María García",
      guest_email: "guest@example.com",
      checkin: "2099-08-08",
      checkout: "2099-08-10",
      guests: 2,
      pets: 1,
      status: "finalized",
      payment_status: "paid",
      ...overrides,
    })) as { id: number };
    return saved.id;
  };
  return { store, reviews, admin, crons, stats, directory, notifications, addReservation };
};

describe("review eligibility rules", () => {
  it("allows a paid stay from the checkout day to checkout + 14 days", () => {
    expect(eligibility({}, { today: "2099-08-10" })).toMatchObject({
      eligible: true,
      deadline: "2099-08-24",
      days_left: 15,
    });
    expect(eligibility({}, { today: "2099-08-24" })).toMatchObject({
      eligible: true,
      days_left: 1,
    });
    expect(eligibility({ status: "confirmed" }).eligible).toBe(true);
    expect(eligibility({ payment_status: "partially_refunded" }).eligible).toBe(
      true,
    );
  });

  it("rejects before checkout and after the window", () => {
    expect(eligibility({}, { today: "2099-08-09" }).reason).toBe(
      REVIEW_INELIGIBLE.CHECKOUT_NOT_PASSED,
    );
    expect(eligibility({}, { today: "2099-08-25" })).toMatchObject({
      eligible: false,
      reason: REVIEW_INELIGIBLE.WINDOW_CLOSED,
      days_left: 0,
    });
  });

  it("rejects cancelled, unpaid, pending, refunded and no-show stays", () => {
    expect(eligibility({ status: "cancelled" }).reason).toBe(
      REVIEW_INELIGIBLE.CANCELLED,
    );
    expect(eligibility({ status: "pending" }).reason).toBe(
      REVIEW_INELIGIBLE.NOT_PAID,
    );
    expect(eligibility({ payment_status: "pending" }).reason).toBe(
      REVIEW_INELIGIBLE.NOT_PAID,
    );
    expect(eligibility({ payment_status: "refunded" }).reason).toBe(
      REVIEW_INELIGIBLE.NOT_PAID,
    );
    expect(eligibility({}, { noShow: true }).reason).toBe(
      REVIEW_INELIGIBLE.NO_SHOW,
    );
  });

  it("rejects another traveler and a second review", () => {
    expect(eligibility({}, { user: OTHER_USER }).reason).toBe(
      REVIEW_INELIGIBLE.NOT_OWNER,
    );
    expect(eligibility({}, { hasReview: true }).reason).toBe(
      REVIEW_INELIGIBLE.ALREADY_REVIEWED,
    );
  });
});

describe("review input validation", () => {
  it("requires every criterion as an integer 1-5", () => {
    expect(validateReviewInput({ ratings: RATINGS, body: BODY }).ok).toBe(true);
    for (const bad of [0, 6, 2.5, "4", null]) {
      const result = validateReviewInput({
        ratings: { ...RATINGS, rating_location: bad },
        body: BODY,
      });
      expect(result).toEqual({ ok: false, error: REVIEW_ERROR.INVALID_RATING });
    }
    const { rating_value: _omit, ...missing } = RATINGS;
    expect(validateReviewInput({ ratings: missing, body: BODY }).ok).toBe(
      false,
    );
  });

  it("checks the text length (30-2000) and the optional title (<=120)", () => {
    expect(
      validateReviewInput({ ratings: RATINGS, body: "   corto   " }),
    ).toEqual({ ok: false, error: REVIEW_ERROR.INVALID_BODY });
    expect(
      validateReviewInput({ ratings: RATINGS, body: "a".repeat(2001) }).ok,
    ).toBe(false);
    expect(
      validateReviewInput({ ratings: RATINGS, body: BODY, title: "t".repeat(121) }),
    ).toEqual({ ok: false, error: REVIEW_ERROR.INVALID_TITLE });
    const ok = validateReviewInput({
      ratings: RATINGS,
      body: `  ${BODY}  `,
      title: "  ",
    });
    expect(ok).toMatchObject({ ok: true, value: { title: null, body: BODY } });
  });

  it("DTO rejects out-of-range ratings and short bodies", async () => {
    const good = plainToInstance(CreateReviewDto, { ...RATINGS, body: BODY });
    expect(await validate(good)).toHaveLength(0);
    const bad = plainToInstance(CreateReviewDto, {
      ...RATINGS,
      rating_cleanliness: 7,
      body: "muy bien",
    });
    const errors = await validate(bad);
    expect(errors.map(error => error.property).sort()).toEqual([
      "body",
      "rating_cleanliness",
    ]);
  });

  it("validates report reasons ('other' needs a detail)", () => {
    expect(validateReport("offensive", undefined)).toEqual({
      reason: "offensive",
      detail: null,
    });
    expect(validateReport("nope", "x")).toBeNull();
    expect(validateReport("other", "corto")).toBeNull();
    expect(validateReport("other", "No es de este alojamiento")).not.toBeNull();
  });
});

describe("review display helpers", () => {
  it("shows first name + initial only", () => {
    expect(reviewAuthorDisplay("maría garcía lópez")).toBe("María G.");
    expect(reviewAuthorDisplay("JOSÉ")).toBe("José");
    expect(reviewAuthorDisplay("  ")).toBe("Viajero");
    expect(reviewAuthorDisplay(null)).toBe("Viajero");
  });

  it("summarizes the dogs of the reservation snapshot", () => {
    expect(reviewDogSummary([{ size: { name: "Mediano" } }], 1)).toBe(
      "Viajó con 1 perro mediano",
    );
    expect(
      reviewDogSummary(
        [{ size: { name: "Mediano" } }, { size: { name: "Grande" } }],
        2,
      ),
    ).toBe("Viajó con 2 perros (mediano, grande)");
    expect(reviewDogSummary(null, 2)).toBe("Viajó con 2 perros");
    expect(reviewDogSummary(null, 0)).toBeNull();
  });

  it("computes averages with two decimals", () => {
    const stats = computeReviewStats([
      { ...RATINGS },
      { ...RATINGS, rating_overall: 4, rating_location: 4 },
      { ...RATINGS, rating_overall: 4, rating_location: 5 },
    ]);
    expect(stats).toMatchObject({
      review_count: 3,
      avg_overall: 4.33,
      avg_location: 4,
      avg_dog_facilities: 4,
    });
    expect(computeReviewStats([]).avg_overall).toBeNull();
  });

  it("pages with limit + 1 rows", () => {
    expect(pageOf([1, 2, 3, 4, 5, 6], 2, 2)).toEqual({
      rows: [3, 4],
      has_more: true,
    });
    expect(pageOf([1, 2, 3], 2, 2)).toEqual({ rows: [3], has_more: false });
  });

  it("escapes user text in the emails and skips a missing recipient", () => {
    const built = buildReviewEmail(REVIEW_EMAIL.NEW_REVIEW_HOST, {
      to: "host@example.com",
      site_name: "Casa <b>",
      reservation_id: 7,
      review_id: 3,
      body: "<script>x</script>",
      link: "https://example.com",
    });
    expect(built?.html).not.toContain("<script>");
    expect(built?.html).toContain("&lt;script&gt;");
    expect(built?.text).toContain("<script>x</script>");
    expect(
      buildReviewEmail(REVIEW_EMAIL.INVITE_TRAVELER, {
        to: " ",
        site_name: "Casa",
        reservation_id: 7,
        link: "x",
      }),
    ).toBeNull();
  });
});

describe("ReviewsService (traveler)", () => {
  it("creates one review per reservation and updates the site aggregate", async () => {
    const fx = createFixture();
    const id = await fx.addReservation();
    await fx.store.repository(ReservationSnapshotEntity).save({
      reservation_id: id,
      version: 1,
      reason: "checkout",
      payload: { dogs: [{ size: { name: "Mediano" } }] },
    });

    const created = await fx.reviews.createForTraveler(
      TRAVELER,
      id,
      { ...RATINGS, body: BODY, title: "Genial" },
      NOW,
    );
    expect(created).toMatchObject({
      reservation_id: id,
      author: "María G.",
      dog_summary: "Viajó con 1 perro mediano",
      status: REVIEW_STATUS.PUBLISHED,
      stay_month: "2099-08",
    });
    expect(fx.notifications.notifyNewReview).toHaveBeenCalledTimes(1);
    expect(await fx.reviews.summary(SITE)).toMatchObject({
      count: 1,
      average: 5,
      criteria: { dog_facilities: 4, location: 3 },
    });

    await expect(
      fx.reviews.createForTraveler(TRAVELER, id, { ...RATINGS, body: BODY }, NOW),
    ).rejects.toThrow(ConflictException);
    expect(fx.store.rows(SiteReviewEntity)).toHaveLength(1);
  });

  it("hides another traveler's reservation (404) and rejects ineligible stays", async () => {
    const fx = createFixture();
    const id = await fx.addReservation();
    await expect(
      fx.reviews.createForTraveler(OTHER_USER, id, { ...RATINGS, body: BODY }, NOW),
    ).rejects.toThrow(NotFoundException);

    const cancelled = await fx.addReservation({ status: "cancelled" });
    await expect(
      fx.reviews.createForTraveler(TRAVELER, cancelled, { ...RATINGS, body: BODY }, NOW),
    ).rejects.toThrow(REVIEW_INELIGIBLE.CANCELLED);

    const old = await fx.addReservation({ checkout: "2099-07-20" });
    await expect(
      fx.reviews.createForTraveler(TRAVELER, old, { ...RATINGS, body: BODY }, NOW),
    ).rejects.toThrow(REVIEW_INELIGIBLE.WINDOW_CLOSED);

    const future = await fx.addReservation({ checkout: "2099-08-14" });
    await expect(
      fx.reviews.createForTraveler(TRAVELER, future, { ...RATINGS, body: BODY }, NOW),
    ).rejects.toThrow(BadRequestException);

    const noShow = await fx.addReservation();
    await fx.store.repository(ReservationEventEntity).save({
      reservation_id: noShow,
      event_type: "no_show_confirmed",
    });
    await expect(
      fx.reviews.createForTraveler(TRAVELER, noShow, { ...RATINGS, body: BODY }, NOW),
    ).rejects.toThrow(REVIEW_INELIGIBLE.NO_SHOW);
  });

  it("accepts provider (Nuitee) reservations like booking ones", async () => {
    const fx = createFixture();
    const id = await fx.addReservation({
      source: "nuitee",
      status: "confirmed",
      provider_status: "confirmed",
    });
    const created = await fx.reviews.createForTraveler(
      TRAVELER,
      id,
      { ...RATINGS, body: BODY },
      NOW,
    );
    expect(created.status).toBe(REVIEW_STATUS.PUBLISHED);
    expect(fx.store.rows(SiteReviewEntity)[0]).toMatchObject({
      source: "nuitee",
      dog_summary: "Viajó con 1 perro",
    });
  });

  it("lists pending stays with the deadline and drops reviewed ones", async () => {
    const fx = createFixture();
    const first = await fx.addReservation();
    await fx.addReservation({ checkout: "2099-08-01" });
    await fx.addReservation({ checkout: "2099-07-01" });
    await fx.addReservation({ user_id: OTHER_USER });

    const pending = await fx.reviews.listPendingForTraveler(TRAVELER, NOW);
    expect(pending.items.map(item => [item.checkout, item.deadline, item.days_left])).toEqual(
      expect.arrayContaining([
        ["2099-08-10", "2099-08-24", 13],
        ["2099-08-01", "2099-08-15", 4],
      ]),
    );
    expect(pending.items).toHaveLength(2);

    await fx.reviews.createForTraveler(TRAVELER, first, { ...RATINGS, body: BODY }, NOW);
    const after = await fx.reviews.listPendingForTraveler(TRAVELER, NOW);
    expect(after.items.map(item => item.reservation_id)).not.toContain(first);
    expect((await fx.reviews.listForTraveler(TRAVELER)).items).toHaveLength(1);
  });
});

describe("ReviewsService (host + reports) and admin moderation", () => {
  const setup = async () => {
    const fx = createFixture();
    const id = await fx.addReservation();
    const review = await fx.reviews.createForTraveler(
      TRAVELER,
      id,
      { ...RATINGS, body: BODY },
      NOW,
    );
    return { fx, review };
  };

  it("lets the host reply once, only for its own site", async () => {
    const { fx, review } = await setup();
    await expect(
      fx.reviews.replyAsHost(OTHER_SITE, review.id, "Gracias por venir", NOW),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      fx.reviews.replyAsHost(SITE, review.id, " ", NOW),
    ).rejects.toThrow(REVIEW_ERROR.INVALID_REPLY);

    const replied = await fx.reviews.replyAsHost(SITE, review.id, "¡Gracias, Luna!", NOW);
    expect(replied).toMatchObject({
      can_reply: false,
      reply: { body: "¡Gracias, Luna!" },
    });
    expect(fx.notifications.notifyReply).toHaveBeenCalledTimes(1);
    await expect(
      fx.reviews.replyAsHost(SITE, review.id, "Otra respuesta", NOW),
    ).rejects.toThrow(REVIEW_ERROR.ALREADY_REPLIED);

    const page = await fx.reviews.listForHost(SITE, REVIEW_HOST_FILTER.UNANSWERED, 20, 0);
    expect(page.items).toHaveLength(0);
    expect(page.unanswered).toBe(0);
  });

  it("flags a report for V4P once per reporter and shows it first in admino", async () => {
    const { fx, review } = await setup();
    await fx.reviews.reportAsHost(SITE, review.id, "false_information", "No vino con perro", NOW);
    await expect(
      fx.reviews.reportAsHost(SITE, review.id, "offensive", undefined, NOW),
    ).rejects.toThrow(REVIEW_ERROR.ALREADY_REPORTED);
    await expect(
      fx.reviews.reportAsHost(OTHER_SITE, review.id, "offensive", undefined, NOW),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      fx.reviews.reportAsUser(TRAVELER, review.id, "spam", undefined, NOW),
    ).rejects.toThrow(REVIEW_ERROR.OWN_REVIEW);
    await fx.reviews.reportAsUser(OTHER_USER, review.id, "spam", undefined, NOW);
    expect(fx.notifications.notifyReport).toHaveBeenCalledTimes(2);

    const reported = await fx.admin.list({
      filter: REVIEW_ADMIN_FILTER.REPORTED,
      limit: 25,
      offset: 0,
    });
    expect(reported.items.map(item => [item.id, item.reports_open])).toEqual([
      [review.id, 2],
    ]);
    expect(reported.counters).toEqual({ reported: 1, hidden: 0 });

    const host = await fx.reviews.listForHost(SITE, REVIEW_HOST_FILTER.ALL, 20, 0);
    expect(host.items[0].reported_by_host).toBe(true);

    const dismissed = await fx.admin.dismissReports(review.id, "Se mantiene", { name: "Ana" }, NOW);
    expect(dismissed.review.reports_open).toBe(0);
    expect(dismissed.reports.every(r => r.status === REVIEW_REPORT_STATUS.DISMISSED)).toBe(true);
    await expect(
      fx.admin.dismissReports(review.id, undefined, null, NOW),
    ).rejects.toThrow(REVIEW_ERROR.NO_OPEN_REPORTS);
  });

  it("hide removes the review from the public list and the aggregate; unhide restores it", async () => {
    const { fx, review } = await setup();
    await fx.reviews.reportAsHost(SITE, review.id, "offensive", undefined, NOW);

    const hidden = await fx.admin.hide(review.id, "Insultos", { name: "Ana" }, NOW);
    expect(hidden.review).toMatchObject({
      status: REVIEW_STATUS.HIDDEN,
      hidden_note: "Insultos",
      reports_open: 0,
    });
    expect(hidden.reports[0].status).toBe(REVIEW_REPORT_STATUS.ACTIONED);
    expect(hidden.moderation_log.map(entry => entry.action)).toEqual(["hide"]);
    expect((await fx.reviews.listPublic(SITE, 5, 0)).items).toHaveLength(0);
    expect(await fx.reviews.summary(SITE)).toMatchObject({ count: 0, average: null });
    await expect(
      fx.reviews.replyAsHost(SITE, review.id, "Gracias", NOW),
    ).rejects.toThrow(REVIEW_ERROR.HIDDEN);
    await expect(
      fx.reviews.reportAsUser(OTHER_USER, review.id, "spam", undefined, NOW),
    ).rejects.toThrow(NotFoundException);
    await expect(fx.admin.hide(review.id, undefined, null, NOW)).rejects.toThrow(
      ConflictException,
    );

    const restored = await fx.admin.unhide(review.id, undefined, null, NOW);
    expect(restored.review.status).toBe(REVIEW_STATUS.PUBLISHED);
    expect((await fx.reviews.listPublic(SITE, 5, 0)).items).toHaveLength(1);
    expect(await fx.reviews.summary(SITE)).toMatchObject({ count: 1, average: 5 });
  });

  it("hides a host reply from the public view only", async () => {
    const { fx, review } = await setup();
    await fx.reviews.replyAsHost(SITE, review.id, "Respuesta inadecuada", NOW);
    await fx.admin.setReplyVisibility(review.id, "hidden", "Tono", null, NOW);
    const [pub] = (await fx.reviews.listPublic(SITE, 5, 0)).items;
    expect(pub.reply).toBeNull();
    const [host] = (await fx.reviews.listForHost(SITE, REVIEW_HOST_FILTER.ALL, 20, 0)).items;
    expect(host).toMatchObject({ reply_hidden: true, can_reply: false });
  });
});

describe("ReviewCronsService", () => {
  it("invites once at checkout and reminds once 3 days before the window closes", async () => {
    const fx = createFixture();
    const id = await fx.addReservation({ checkout: "2099-08-12" });
    await fx.addReservation({ checkout: "2099-08-12", status: "cancelled" });
    await fx.addReservation({ checkout: "2099-08-12", payment_status: "pending" });

    const day0 = await fx.crons.run(new Date("2099-08-12T10:00:00Z"));
    expect(day0.invited).toBe(1);
    expect(fx.store.rows(ReviewRequestEntity)).toHaveLength(1);
    expect(fx.store.rows(ReviewRequestEntity)[0]).toMatchObject({ reservation_id: id });

    const day1 = await fx.crons.run(new Date("2099-08-13T10:00:00Z"));
    expect(day1.invited).toBe(0);

    // checkout + 11: 3 days left after today (deadline 2099-08-26).
    const day11 = await fx.crons.run(new Date("2099-08-23T10:00:00Z"));
    expect(day11.reminded).toBe(1);
    const day12 = await fx.crons.run(new Date("2099-08-24T10:00:00Z"));
    expect(day12.reminded).toBe(0);
    expect(
      (fx.notifications.sendInvitation.mock.calls as unknown as unknown[][]).map(call => call[0]),
    ).toEqual([
      REVIEW_EMAIL.INVITE_TRAVELER,
      REVIEW_EMAIL.REMINDER_TRAVELER,
    ]);
  });

  it("selects candidates with the pure rules", () => {
    const base = {
      reservation: reservation({ checkout: "2099-08-10" }),
      hasReview: false,
      noShowConfirmed: false,
      request: null,
    };
    expect(shouldInvite(base, "2099-08-10")).toBe(true);
    expect(shouldInvite(base, "2099-08-12")).toBe(true);
    // Never backfills the whole window.
    expect(shouldInvite(base, "2099-08-13")).toBe(false);
    expect(shouldInvite({ ...base, request: { invited_at: NOW } }, "2099-08-10")).toBe(false);
    expect(shouldInvite({ ...base, hasReview: true }, "2099-08-10")).toBe(false);
    expect(shouldInvite({ ...base, noShowConfirmed: true }, "2099-08-10")).toBe(false);

    const invited = { ...base, request: { invited_at: NOW, reminded_at: null } };
    expect(shouldRemind(invited, "2099-08-20")).toBe(false);
    expect(shouldRemind(invited, "2099-08-21")).toBe(true);
    expect(shouldRemind(invited, "2099-08-24")).toBe(true);
    expect(shouldRemind(invited, "2099-08-25")).toBe(false);
    // Not invited → no reminder; reminded → never again; reviewed → none.
    expect(shouldRemind(base, "2099-08-21")).toBe(false);
    expect(
      shouldRemind({ ...invited, request: { invited_at: NOW, reminded_at: NOW } }, "2099-08-21"),
    ).toBe(false);
    expect(shouldRemind({ ...invited, hasReview: true }, "2099-08-21")).toBe(false);
  });
});

describe("host dashboard reviews pending item", () => {
  it("adds unanswered reviews only when the block was readable", () => {
    const input = {
      host_kind: "provider" as const,
      window_reservations: [],
      incidents: { open_count: 0, cannot_host_open: 0 },
      payouts_blocked: 0,
    };
    expect(buildPending(input).map(item => item.code)).not.toContain(
      DASHBOARD_PENDING.REVIEWS_UNANSWERED,
    );
    const items = buildPending({
      ...input,
      reviews: { count: 3, average: 4.5, unanswered: 2 },
    });
    expect(items.at(-1)).toEqual({
      code: DASHBOARD_PENDING.REVIEWS_UNANSWERED,
      count: 2,
      target: DASHBOARD_TARGET.REVIEWS,
    });
  });
});
