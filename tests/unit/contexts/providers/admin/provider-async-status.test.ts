import { describe, expect, it } from "vitest";

import {
  canTransitionPhotos,
  canTransitionRewrite,
  fallbackRewriteOriginal,
  fillsAfterRewrite,
  finishedRewriteState,
  isPhotosStale,
  isRetryableRewrite,
  nextPhotosState,
  pendingRewriteState,
  readPhotosState,
  readRewriteState,
  requeueRewriteState,
  retryRewriteState,
  rewriteFollowUpJobId,
  rewriteJobId,
  runningRewriteState,
  shouldReplaceWithRewrite,
  skippedRewriteState,
  TEXT_GATE_REASON,
  textPublishGate,
} from "@/contexts/providers/admin/domain/provider-async-status";
import { syncedContentSnapshot } from "@/contexts/provider-reservations/services/provider-hotel-sync.service";
import { legacyDescriptionColumns } from "@/contexts/providers/domain/content-rewrite";
import { toStalePhotoSites } from "@/contexts/providers/services/provider-room-photos.service";
import { isFinalAttempt } from "@/contexts/providers/services/provider-content-rewrite.processor";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const ORIGINAL = {
  description1_l1: "Hotel junto al mar",
  description2_l1: "<p>Hotel junto al mar con piscina.</p>",
};

describe("rewrite job ids", () => {
  it("is deterministic per site and has no ':'", () => {
    expect(rewriteJobId(42)).toBe("provider-rewrite-site-42");
    expect(rewriteJobId(42)).toBe(rewriteJobId(42));
    expect(rewriteFollowUpJobId(42)).toBe("provider-rewrite-site-42-next");
    expect(rewriteJobId(42)).not.toContain(":");
  });
});

describe("rewrite state transitions", () => {
  it("pending -> running -> done keeps the original and timestamps", () => {
    const pending = pendingRewriteState(NOW, {
      includeHotel: true,
      original: ORIGINAL,
    });
    expect(pending).toMatchObject({
      status: "pending",
      include_hotel: true,
      original: ORIGINAL,
      attempts: 0,
      queued_at: NOW.toISOString(),
    });
    const running = runningRewriteState(pending, NOW);
    expect(running.status).toBe("running");
    expect(running.started_at).toBe(NOW.toISOString());
    const done = finishedRewriteState(
      running,
      { status: "done", model: "claude-haiku", error: null },
      NOW,
    );
    expect(done).toMatchObject({
      status: "done",
      model: "claude-haiku",
      original: ORIGINAL,
      finished_at: NOW.toISOString(),
    });
  });

  it("failed attempt with retries left goes back to pending and counts", () => {
    const pending = pendingRewriteState(NOW, {
      includeHotel: true,
      original: ORIGINAL,
    });
    const retry = retryRewriteState(runningRewriteState(pending, NOW), NOW, "timeout");
    expect(retry).toMatchObject({ status: "pending", error: "timeout", attempts: 1 });
    expect(retryRewriteState(retry, NOW, "timeout").attempts).toBe(2);
  });

  it("requeue keeps the stored original over the fallback", () => {
    const done = finishedRewriteState(
      pendingRewriteState(NOW, { includeHotel: true, original: ORIGINAL }),
      { status: "failed", model: null, error: "x" },
      NOW,
    );
    const requeued = requeueRewriteState(done, NOW, {
      includeHotel: false,
      original: { description1_l1: "otro", description2_l1: null },
    });
    expect(requeued).toMatchObject({
      status: "pending",
      error: null,
      include_hotel: true,
      original: ORIGINAL,
      attempts: 0,
    });
    const fresh = requeueRewriteState(null, NOW, {
      includeHotel: false,
      original: { description1_l1: null, description2_l1: null },
    });
    expect(fresh.include_hotel).toBe(false);
  });

  it("validates transitions", () => {
    expect(canTransitionRewrite(null, "pending")).toBe(true);
    expect(canTransitionRewrite(null, "running")).toBe(false);
    expect(canTransitionRewrite("pending", "running")).toBe(true);
    expect(canTransitionRewrite("pending", "done")).toBe(false);
    expect(canTransitionRewrite("running", "done")).toBe(true);
    expect(canTransitionRewrite("running", "failed")).toBe(true);
    expect(canTransitionRewrite("done", "pending")).toBe(true);
    expect(canTransitionRewrite("done", "running")).toBe(false);
  });

  it("only API failures are retryable", () => {
    expect(isRetryableRewrite({ status: "failed" })).toBe(true);
    expect(isRetryableRewrite({ status: "skipped" })).toBe(false);
    expect(isRetryableRewrite({ status: "partial" })).toBe(false);
  });

  it("reads old snapshots (pre-queue) tolerantly", () => {
    expect(readRewriteState(null)).toBeNull();
    expect(readRewriteState({ v4p_rewrite: { status: "weird" } })).toBeNull();
    const old = readRewriteState({
      v4p_rewrite: { status: "failed", model: "m", at: "x", error: "e" },
    });
    expect(old).toEqual({ status: "failed", model: "m", at: "x", error: "e" });
    expect(skippedRewriteState(NOW, "site_has_rooms")).toMatchObject({
      status: "skipped",
      error: "site_has_rooms",
      include_hotel: false,
    });
  });

  it("final attempt detection (BullMQ attemptsMade counts failures)", () => {
    expect(isFinalAttempt({ attemptsMade: 0, opts: { attempts: 3 } })).toBe(false);
    expect(isFinalAttempt({ attemptsMade: 1, opts: { attempts: 3 } })).toBe(false);
    expect(isFinalAttempt({ attemptsMade: 2, opts: { attempts: 3 } })).toBe(true);
    expect(isFinalAttempt({ attemptsMade: 0, opts: {} })).toBe(false);
  });
});

describe("never clobber edits", () => {
  it("replaces only when the current value is still the original", () => {
    expect(shouldReplaceWithRewrite("abc", "abc")).toBe(true);
    expect(shouldReplaceWithRewrite("abc editado", "abc")).toBe(false);
    expect(shouldReplaceWithRewrite(null, "abc")).toBe(false);
    expect(shouldReplaceWithRewrite("", "")).toBe(false);
    expect(shouldReplaceWithRewrite("abc", null)).toBe(false);
  });

  it("case B: v4p_filled keeps the paraphrased value for the unlink revert", () => {
    const fills = [
      { table: "jsites1" as const, column: "geolat", value: "41.1" },
      { table: "jsites2" as const, column: "description1_l1", value: "orig" },
      { table: "jsites2" as const, column: "description2_l1", value: "<p>orig</p>" },
    ];
    expect(fillsAfterRewrite(fills, { description1_l1: "nuevo" })).toEqual([
      fills[0],
      { ...fills[1], value: "nuevo" },
      fills[2],
    ]);
  });

  it("fallback original: case A maps the provider description, case B the filled gaps", () => {
    const description = "<p>Hotel &amp; spa</p>";
    const caseA = fallbackRewriteOriginal({ origin: "import", description });
    const columns = legacyDescriptionColumns(description);
    expect(caseA).toEqual({
      includeHotel: true,
      original: {
        description1_l1: columns.description1_l1,
        description2_l1: columns.description2_l1,
      },
    });
    const caseB = fallbackRewriteOriginal({
      origin: "link",
      v4p_filled: [
        { table: "jsites1", column: "geolat", value: "1" },
        { table: "jsites2", column: "description2_l1", value: "<p>x</p>" },
      ],
    });
    expect(caseB).toEqual({
      includeHotel: true,
      original: { description1_l1: null, description2_l1: "<p>x</p>" },
    });
    expect(fallbackRewriteOriginal({ origin: "link" }).includeHotel).toBe(false);
  });
});

describe("photos status", () => {
  it("pending -> running -> done with counts", () => {
    const pending = nextPhotosState(null, { status: "pending" }, NOW);
    expect(pending).toMatchObject({ status: "pending", imported: 0, error: null });
    const running = nextPhotosState(pending, { status: "running", imported: 9 }, NOW);
    expect(running).toMatchObject({ status: "running", imported: 0 });
    const done = nextPhotosState(
      running,
      { status: "done", imported: 8, failed: 1, rooms_imported: 2, room_photos: 7 },
      NOW,
    );
    expect(done).toMatchObject({
      status: "done",
      imported: 8,
      failed: 1,
      rooms_imported: 2,
      room_photos: 7,
      error: null,
      updated_at: NOW.toISOString(),
    });
    expect(readPhotosState({ v4p_photos: done })).toEqual(done);
  });

  it("failed keeps an error code; invalid transitions return null", () => {
    const running = nextPhotosState(null, { status: "running" }, NOW);
    expect(nextPhotosState(running, { status: "failed" }, NOW)?.error).toBe(
      "download_failed",
    );
    const done = nextPhotosState(running, { status: "done" }, NOW);
    expect(nextPhotosState(done, { status: "done" }, NOW)).toBeNull();
    expect(nextPhotosState(done, { status: "failed" }, NOW)).toBeNull();
    expect(canTransitionPhotos("done", "running")).toBe(true);
    expect(canTransitionPhotos("failed", "pending")).toBe(true);
    expect(canTransitionPhotos("running", "running")).toBe(true);
  });

  it("stale detection: pending > 2 min, running > 15 min", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(isPhotosStale({ status: "pending", updated_at: at(60_000) }, NOW)).toBe(false);
    expect(isPhotosStale({ status: "pending", updated_at: at(121_000) }, NOW)).toBe(true);
    expect(isPhotosStale({ status: "running", updated_at: at(10 * 60_000) }, NOW)).toBe(false);
    expect(isPhotosStale({ status: "running", updated_at: at(16 * 60_000) }, NOW)).toBe(true);
    expect(isPhotosStale({ status: "done", updated_at: at(99 * 60_000) }, NOW)).toBe(false);
    expect(isPhotosStale({ status: "running", updated_at: "" }, NOW)).toBe(true);
    expect(isPhotosStale(null, NOW)).toBe(false);
  });

  it("toStalePhotoSites filters, normalizes and sorts oldest first", () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const rows = [
      { site_id: "7", photos_status: "pending", updated_at: at(5 * 60_000) },
      { site_id: 8, photos_status: "pending", updated_at: at(30_000) },
      { site_id: 9, photos_status: "running", updated_at: at(60 * 60_000) },
      { site_id: 10, photos_status: "done", updated_at: at(60 * 60_000) },
      { site_id: 0, photos_status: "running", updated_at: at(60 * 60_000) },
    ];
    expect(toStalePhotoSites(rows, NOW).map(row => row.site_id)).toEqual([9, 7]);
  });
});

describe("publish text gate", () => {
  const columns = (current1: string | null, current2: string | null) => [
    { original: ORIGINAL.description1_l1, current: current1 },
    { original: ORIGINAL.description2_l1, current: current2 },
  ];

  it("done always passes", () => {
    expect(
      textPublishGate({
        status: "done",
        columns: columns(ORIGINAL.description1_l1, ORIGINAL.description2_l1),
      }),
    ).toEqual({ allowed: true, reason: TEXT_GATE_REASON.REWRITTEN });
  });

  it("blocks pending/failed while any column keeps the Nuitee text", () => {
    for (const status of ["pending", "running", "failed", "partial", "skipped", null] as const) {
      expect(
        textPublishGate({
          status,
          columns: columns("editado", ORIGINAL.description2_l1),
        }),
      ).toEqual({ allowed: false, reason: TEXT_GATE_REASON.NOT_REWRITTEN });
    }
  });

  it("passes when the admin edited every provider column", () => {
    expect(
      textPublishGate({ status: "failed", columns: columns("a", "<p>b</p>") }),
    ).toEqual({ allowed: true, reason: TEXT_GATE_REASON.EDITED });
  });

  it("passes with the explicit 'He revisado el texto' flag", () => {
    expect(
      textPublishGate({
        status: "failed",
        columns: columns(ORIGINAL.description1_l1, ORIGINAL.description2_l1),
        textReviewed: true,
      }),
    ).toEqual({ allowed: true, reason: TEXT_GATE_REASON.REVIEWED });
  });

  it("no provider text (case B without filled gaps) passes", () => {
    expect(
      textPublishGate({
        status: "skipped",
        columns: [
          { original: null, current: "texto propio" },
          { original: "", current: "otro" },
        ],
      }),
    ).toEqual({ allowed: true, reason: TEXT_GATE_REASON.NO_PROVIDER_TEXT });
  });
});

describe("weekly sync keeps V4P snapshot keys", () => {
  it("keeps rewrite/photos/case B keys over the fresh provider content", () => {
    const previous = {
      name: "old",
      origin: "link",
      v4p_rewrite: { status: "done" },
      v4p_photos: { status: "done" },
      v4p_filled: [{ table: "jsites2", column: "description1_l1", value: "x" }],
      v4p_appended_images: ["a.jpg"],
      v4p_previous_derived: { precio: "1" },
      v4p_text_reviewed: { at: "x", by: "admin" },
    };
    const next = syncedContentSnapshot(previous, { name: "new" } as never);
    expect(next).toMatchObject({
      name: "new",
      origin: "link",
      v4p_rewrite: { status: "done" },
      v4p_photos: { status: "done" },
      v4p_appended_images: ["a.jpg"],
      v4p_previous_derived: { precio: "1" },
      v4p_text_reviewed: { at: "x", by: "admin" },
    });
    expect(next.v4p_filled).toHaveLength(1);
  });
});
