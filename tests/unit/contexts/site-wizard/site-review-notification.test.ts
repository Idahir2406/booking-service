import type { WizardReviewPayload } from "@/src/contexts/site-wizard/types/site-wizard.types";

import { bookingAdminRecipients, envs } from "@/src/contexts/shared/configs/envs";
import {
  SiteReviewNotifierService,
  siteSubmittedAdminMail,
} from "@/src/contexts/site-wizard/services/site-review-notifier.service";
import { SiteReviewWizardService } from "@/src/contexts/site-wizard/services/site-review-wizard.service";

const SITE_ID = 77;
const BODY = { accept: true, terms_version: "2026-09", user_id: 5 };

/** Fake site_settings row: wizard_completed_at NULL until the first publish. */
function setup(options: { submitted?: boolean; notifyFails?: boolean } = {}) {
  let completedAt: Date | null = options.submitted ? new Date("2026-11-01T10:00:00Z") : null;
  const query = vi.fn((sql: string) => {
    if (sql.startsWith("UPDATE")) {
      if (completedAt === null) {
        completedAt = new Date();
        return Promise.resolve({ affectedRows: 1 });
      }
      return Promise.resolve({ affectedRows: 0 });
    }
    return Promise.resolve({ affectedRows: 1 });
  });
  const repository = { metadata: { tableName: "site_settings" }, manager: { query } };
  const legacyDb = {
    queryOne: vi.fn(() => Promise.resolve({ name: " Casa Rural El Pinar ", email: "host@example.com" })),
  };
  const notifier = {
    notifySubmitted: vi.fn(() =>
      options.notifyFails ? Promise.reject(new Error("smtp down")) : Promise.resolve(true),
    ),
  };
  const service = new SiteReviewWizardService(
    legacyDb as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    notifier as never,
    repository as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const review = { can_publish: true, missing_required: [] } as unknown as WizardReviewPayload;
  vi.spyOn(service, "get").mockResolvedValue(review);
  return { service, notifier, query, review };
}

describe("own-host wizard publish -> admin review email", () => {
  it("emails the admin once, on the transition into review", async () => {
    const ctx = setup();
    await ctx.service.publish(SITE_ID, BODY);
    expect(ctx.notifier.notifySubmitted).toHaveBeenCalledTimes(1);
    expect(ctx.notifier.notifySubmitted).toHaveBeenCalledWith({
      siteId: SITE_ID,
      siteName: "Casa Rural El Pinar",
      hostEmail: "host@example.com",
    });

    // Double click / retry: already pending, no second email.
    await ctx.service.publish(SITE_ID, BODY);
    expect(ctx.notifier.notifySubmitted).toHaveBeenCalledTimes(1);
  });

  it("does not email when the listing was already submitted", async () => {
    const ctx = setup({ submitted: true });
    const result = await ctx.service.publish(SITE_ID, BODY);
    expect(result).toBe(ctx.review);
    expect(ctx.notifier.notifySubmitted).not.toHaveBeenCalled();
  });

  it("a failing email never fails the submission", async () => {
    const ctx = setup({ notifyFails: true });
    await expect(ctx.service.publish(SITE_ID, BODY)).resolves.toBe(ctx.review);
    expect(ctx.notifier.notifySubmitted).toHaveBeenCalledTimes(1);
  });

  it("does not email (nor write) when the checklist is incomplete", async () => {
    const ctx = setup();
    vi.spyOn(ctx.service, "get").mockResolvedValue({
      can_publish: false,
      missing_required: [],
    } as unknown as WizardReviewPayload);
    await expect(ctx.service.publish(SITE_ID, BODY)).rejects.toThrow();
    expect(ctx.query).not.toHaveBeenCalled();
    expect(ctx.notifier.notifySubmitted).not.toHaveBeenCalled();
  });
});

describe("siteSubmittedAdminMail", () => {
  it("builds the Spanish admin email with flow type, host email and admin link", () => {
    const mail = siteSubmittedAdminMail({ siteId: SITE_ID, siteName: "Casa <Pinar>", hostEmail: "host@example.com" });
    expect(mail.to).toBe(bookingAdminRecipients());
    expect(mail.subject).toBe("Alojamiento enviado a revisión: Casa <Pinar>");
    expect(mail.html).toContain("Casa &lt;Pinar&gt;");
    expect(mail.html).toContain("anfitrión propio");
    expect(mail.html).toContain("host@example.com");
    expect(mail.html).toContain(`admHistorialAlojamiento.php?site_id=${SITE_ID}`);
    expect(mail.text).toContain(`Alojamiento #${SITE_ID}`);
  });
});

describe("SiteReviewNotifierService", () => {
  it("routes to BOOKING_DEV_EMAIL outside production and never throws", async () => {
    const enqueue = vi.fn(() => Promise.resolve({ queued: true }));
    const notifier = new SiteReviewNotifierService({ enqueue } as never);
    const previous = envs.NODE_ENV;
    Object.assign(envs, { NODE_ENV: "development" });
    try {
      expect(await notifier.notifySubmitted({ siteId: SITE_ID, siteName: "Pinar", hostEmail: null })).toBe(true);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          to: envs.BOOKING_DEV_EMAIL,
          subject: `[DEV → ${bookingAdminRecipients()}] Alojamiento enviado a revisión: Pinar`,
        }),
      );

      enqueue.mockImplementationOnce(() => Promise.reject(new Error("redis down")));
      expect(await notifier.notifySubmitted({ siteId: SITE_ID, siteName: "Pinar", hostEmail: null })).toBe(false);
    } finally {
      Object.assign(envs, { NODE_ENV: previous });
    }
  });
});
