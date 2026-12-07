import type { WizardDogPolicy } from "@/src/contexts/site-wizard/types/site-wizard.types";

import { bookingAdminRecipients, envs } from "@/src/contexts/shared/configs/envs";
import { claimErrorCode } from "@/src/contexts/provider-claims/domain/claim-exceptions";
import {
  hashToken,
  invitationExpiry,
  isBcryptHash,
  issueToken,
  petPolicyFromDraft,
  REMINDER_ACTION,
  reminderAction,
  tokenProblem,
} from "@/src/contexts/provider-claims/domain/provider-claim";
import { invitationMail, ProviderClaimsMailerService } from "@/src/contexts/provider-claims/services/provider-claims-mailer.service";
import { ProviderClaimsService } from "@/src/contexts/provider-claims/services/provider-claims.service";
import { ProviderClaimsCronsService } from "@/src/contexts/provider-claims/services/provider-claims-crons.service";
import { ProviderInvitationsService } from "@/src/contexts/provider-claims/services/provider-invitations.service";

import { FakeClaimsStore } from "./fake-claims-store";

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-11-01T10:00:00Z");
const BCRYPT = `$2y$10$${"a".repeat(53)}`;
const BCRYPT_2 = `$2y$10$${"b".repeat(53)}`;
const SITE_ID = 42;

function policy(overrides: Partial<WizardDogPolicy> = {}): WizardDogPolicy {
  return {
    max_pets: 2,
    max_pets_unlimited: false,
    max_size_id: 2,
    ppp_allowed: false,
    supplement_mode: "per_pet_night",
    supplement_amount: 12.5,
    left_alone: "no",
    left_alone_conditions: null,
    full_unit_access: null,
    deposit_required: false,
    deposit_amount: null,
    deposit_return: null,
    deposit_return_days: null,
    notes: "Traed su manta",
    common_zones_answered: true,
    zones: [{ zone_id: 2, other_text: null }],
    dining_zones_answered: true,
    dining_zone_ids: [],
    ...overrides,
  };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(claimErrorCode(error)).toBe(code);
}

function setup() {
  const store = new FakeClaimsStore();
  store.state.sites.push({
    id: SITE_ID,
    name: "Hotel Sol",
    alias: "hotel-sol",
    email: "",
    user_id: null,
    profile_mode: "provider",
  });
  store.state.properties.push({
    id: 7,
    site_id: SITE_ID,
    status: "draft",
    pets_snapshot: {
      petsAllowed: true,
      petPolicy: { allowed: true, fee: null, feeAmountCents: null, feeCurrency: null, feeBasis: null, weightLimit: null, terms: null, text: "Pets allowed" },
      provider_pets_allowed: true,
      provider_pet_policy: { allowed: true, fee: null, feeAmountCents: null, feeCurrency: null, feeBasis: null, weightLimit: null, terms: null, text: "Pets allowed" },
      reviewed: false,
    },
    pets_draft: null,
    pets_changes_pending: false,
  });
  store.state.maxPets.set(SITE_ID, { max_pets: 2, max_pets_unlimited: false });
  const tokens: string[] = [];
  const mailer = {
    sendInvitation: vi.fn((input: { token: string }) => {
      tokens.push(input.token);
      return Promise.resolve(true);
    }),
    sendPublished: vi.fn(() => Promise.resolve(true)),
    sendRejected: vi.fn(() => Promise.resolve(true)),
    sendAdminSubmitted: vi.fn(() => Promise.resolve(true)),
    sendAdminRequestNew: vi.fn(() => Promise.resolve(true)),
    sendAdminContentChange: vi.fn(() => Promise.resolve(true)),
  };
  const admin = new ProviderInvitationsService(store, mailer as never);
  const claims = new ProviderClaimsService(store, mailer as never);
  const crons = new ProviderClaimsCronsService(store, mailer as never);
  const actor = { name: "Ana (admin)" };
  return { store, mailer, admin, claims, crons, tokens, actor };
}

async function invited() {
  const ctx = setup();
  await ctx.admin.invite(SITE_ID, { email: " Reservas@HotelSol.es " }, ctx.actor, T0);
  return { ...ctx, token: ctx.tokens[0] as string };
}

async function claimed() {
  const ctx = await invited();
  await ctx.claims.claim(
    { token: ctx.token, contact_name: "Laura", password_hash: BCRYPT },
    new Date(T0.getTime() + DAY),
  );
  return ctx;
}

describe("provider claim tokens", () => {
  it("issues 32-byte base64url tokens and stores only the sha256", () => {
    const { token, hash } = issueToken();
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(hash).toBe(hashToken(token));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
  });

  it("classifies token problems", () => {
    const base = {
      status: "invited" as const,
      expires_at: invitationExpiry(T0),
      used_at: null,
    };
    expect(tokenProblem(null, T0)).toBe("invalid_token");
    expect(tokenProblem(base, T0)).toBeNull();
    expect(tokenProblem(base, new Date(T0.getTime() + 7 * DAY))).toBe(
      "expired_token",
    );
    expect(tokenProblem({ ...base, status: "revoked" }, T0)).toBe(
      "revoked_token",
    );
    expect(tokenProblem({ ...base, status: "claimed", used_at: T0 }, T0)).toBe(
      "used_token",
    );
    expect(tokenProblem({ ...base, status: "expired" }, T0)).toBe(
      "expired_token",
    );
  });

  it("accepts only PHP bcrypt hashes", () => {
    expect(isBcryptHash(BCRYPT)).toBe(true);
    expect(isBcryptHash("$2b$10$" + "a".repeat(53))).toBe(false);
    expect(isBcryptHash("secret")).toBe(false);
  });

  it("builds the invitation email with the activation link and expiry", () => {
    const mail = invitationMail({
      to: "a@b.es",
      siteName: "Hotel <Sol>",
      token: "tok_123",
      expiresAt: invitationExpiry(T0),
      reminder: false,
    });
    expect(mail.html).toContain("/activar-ficha/tok_123");
    expect(mail.html).toContain("Hotel &lt;Sol&gt;");
    expect(mail.html).toContain("8 de noviembre de 2026");
    expect(mail.text).toContain("channel manager");
  });
});

describe("ProviderInvitationsService.invite / resend / revoke", () => {
  it("stores the hash, normalizes the email and blocks a second invitation", async () => {
    const ctx = await invited();
    const [row] = ctx.store.state.invitations;
    expect(row?.email).toBe("reservas@hotelsol.es");
    expect(row?.token_hash).toBe(hashToken(ctx.token));
    expect(row?.expires_at.getTime()).toBe(T0.getTime() + 7 * DAY);
    expect(row?.invited_by).toBe("Ana (admin)");
    await expectCode(
      ctx.admin.invite(SITE_ID, { email: "otro@hotel.es" }, null, T0),
      "invitation_active",
    );
  });

  it("validates email, site and claim state", async () => {
    const ctx = setup();
    await expectCode(ctx.admin.invite(SITE_ID, { email: "nope" }, null), "invalid_email");
    await expectCode(ctx.admin.invite(1, { email: "a@b.es" }, null), "site_not_found");
    ctx.store.state.sites.push({ id: 5, name: "Otra", alias: null, email: "a@b.es", user_id: 9, profile_mode: "legacy" });
    await expectCode(ctx.admin.invite(SITE_ID, { email: "a@b.es" }, null), "email_in_use_by_site");
    ctx.store.state.profiles.push({ id: 6, email: "viajero@b.es", password: null, role: "customer", name: null });
    await expectCode(ctx.admin.invite(SITE_ID, { email: "viajero@b.es" }, null), "email_in_use_by_traveler");
    ctx.store.state.profiles.push({ id: 9, email: "anfitrion@b.es", password: null, role: "host", name: null });
    await expectCode(ctx.admin.invite(SITE_ID, { email: "anfitrion@b.es" }, null), "account_has_site");
    (ctx.store.state.sites[0] as { user_id: number | null }).user_id = 3;
    await expectCode(ctx.admin.invite(SITE_ID, { email: "x@b.es" }, null), "site_already_claimed");
    await expectCode(ctx.admin.resend(SITE_ID, {}, null), "site_already_claimed");
  });

  it("resend revokes the old token and issues a fresh 7-day one", async () => {
    const ctx = await invited();
    const later = new Date(T0.getTime() + 8 * DAY);
    const view = await ctx.admin.resend(SITE_ID, {}, null, later);
    expect(view.status).toBe("invited");
    expect(view.expires_at).toBe(new Date(later.getTime() + 7 * DAY).toISOString());
    expect(ctx.store.state.invitations[0]?.status).toBe("revoked");
    await expectCode(ctx.claims.verify({ token: ctx.token }, later), "revoked_token");
    const fresh = await ctx.claims.verify({ token: ctx.tokens[1] }, later);
    expect(fresh).toMatchObject({ site_id: SITE_ID, site_name: "Hotel Sol", existing_user: false });
  });

  it("revoke only applies to unused invitations", async () => {
    const ctx = await invited();
    await expectCode(setup().admin.revoke(SITE_ID, null), "invitation_not_found");
    expect((await ctx.admin.revoke(SITE_ID, null)).status).toBe("revoked");
    await expectCode(ctx.admin.revoke(SITE_ID, null), "invalid_state");
  });
});

describe("ProviderClaimsService.claim", () => {
  it("creates a host profile, claims the site and burns the token", async () => {
    const ctx = await invited();
    const view = await ctx.claims.claim(
      { token: ctx.token, contact_name: "  Laura  Gómez ", password_hash: BCRYPT },
      T0,
    );
    expect(view).toMatchObject({ site_id: SITE_ID, email: "reservas@hotelsol.es", name: "Laura Gómez", role: "host" });
    expect(ctx.store.state.profiles[0]).toMatchObject({ email: "reservas@hotelsol.es", password: BCRYPT, role: "host" });
    expect(ctx.store.state.sites[0]).toMatchObject({ user_id: view.user_id, email: "reservas@hotelsol.es" });
    expect(ctx.store.state.invitations[0]).toMatchObject({ status: "claimed", claimed_user_id: view.user_id });
    await expectCode(
      ctx.claims.claim({ token: ctx.token, contact_name: "Laura", password_hash: BCRYPT }, T0),
      "used_token",
    );
  });

  it("requires the current password for an existing account and rolls back", async () => {
    const ctx = await invited();
    ctx.store.state.profiles.push({ id: 77, email: "reservas@hotelsol.es", password: BCRYPT, role: "host", name: null });
    expect(await ctx.claims.verify({ token: ctx.token }, T0)).toMatchObject({ existing_user: true, existing_has_password: true, existing_is_traveler: false });
    await expectCode(
      ctx.claims.claim({ token: ctx.token, contact_name: "Laura", password_hash: BCRYPT_2 }, T0),
      "existing_password_required",
    );
    expect(ctx.store.state.sites[0]?.user_id).toBeNull();
    expect(ctx.store.state.invitations[0]?.status).toBe("invited");

    const view = await ctx.claims.claim(
      { token: ctx.token, contact_name: "Laura", password_hash: BCRYPT_2, existing_verified: true },
      T0,
    );
    expect(view.user_id).toBe(77);
    expect(ctx.store.state.profiles[0]).toMatchObject({ password: BCRYPT_2, role: "host", name: "Laura" });
  });

  it("rejects weak passwords, traveler accounts and expired links", async () => {
    const ctx = await invited();
    await expectCode(ctx.claims.claim({ token: ctx.token, contact_name: "Laura", password_hash: "x" }, T0), "weak_password");
    await expectCode(ctx.claims.claim({ token: "bad", contact_name: "Laura", password_hash: BCRYPT }, T0), "invalid_token");
    await expectCode(
      ctx.claims.claim({ token: ctx.token, contact_name: "Laura", password_hash: BCRYPT }, new Date(T0.getTime() + 7 * DAY)),
      "expired_token",
    );
    ctx.store.state.profiles.push({ id: 5, email: "reservas@hotelsol.es", password: BCRYPT, role: "customer", name: null });
    expect(await ctx.claims.verify({ token: ctx.token }, T0)).toMatchObject({ existing_user: true, existing_is_traveler: true });
    await expectCode(
      ctx.claims.claim({ token: ctx.token, contact_name: "Laura", password_hash: BCRYPT, existing_verified: true }, T0),
      "email_in_use_by_traveler",
    );
  });

  it("request-new emails the admin only for expired/used links", async () => {
    const ctx = await invited();
    expect(await ctx.claims.requestNew({ token: ctx.token }, T0)).toEqual({ ok: true });
    expect(ctx.mailer.sendAdminRequestNew).not.toHaveBeenCalled();
    expect(await ctx.claims.requestNew({ token: "nope" }, T0)).toEqual({ ok: true });
    await ctx.claims.requestNew({ token: ctx.token }, new Date(T0.getTime() + 8 * DAY));
    expect(ctx.mailer.sendAdminRequestNew).toHaveBeenCalledTimes(1);
  });
});

describe("submit / review lifecycle", () => {
  it("submit -> reject -> claimed -> submit -> approve publishes (dog policy per room)", async () => {
    const ctx = await claimed();
    const userId = ctx.store.state.sites[0]?.user_id as number;
    await expectCode(ctx.claims.submit(SITE_ID, { user_id: userId + 1 }), "forbidden");
    await expectCode(ctx.admin.approve(SITE_ID, ctx.actor), "not_submitted");

    const submitted = await ctx.claims.submit(SITE_ID, { user_id: String(userId) });
    expect(submitted.status).toBe("submitted");
    expect(ctx.mailer.sendAdminSubmitted).toHaveBeenCalledTimes(1);

    await expectCode(ctx.admin.reject(SITE_ID, { reason: "no" }, ctx.actor), "invalid_reason");
    const rejected = await ctx.admin.reject(SITE_ID, { reason: "Faltan fotos del jardín" }, ctx.actor);
    expect(rejected).toMatchObject({ status: "claimed", reject_reason: "Faltan fotos del jardín" });
    expect(ctx.mailer.sendRejected).toHaveBeenCalledTimes(1);

    await ctx.claims.submit(SITE_ID, { user_id: userId });
    // Step 3 (per-room unit_pet_policies) not confirmed yet.
    await expectCode(ctx.admin.approve(SITE_ID, ctx.actor), "dog_policy_missing");
    ctx.store.state.maxPets.set(SITE_ID, {
      max_pets: 2,
      max_pets_unlimited: false,
      dog_policy_confirmed: true,
    });

    const approved = await ctx.admin.approve(SITE_ID, ctx.actor, T0);
    expect(approved).toMatchObject({ status: "approved", reject_reason: null });
    expect(ctx.store.state.published).toEqual([SITE_ID]);
    const property = ctx.store.state.properties[0] as unknown as {
      pets_snapshot: Record<string, unknown> & { petPolicy: Record<string, unknown>; provider_pet_policy: Record<string, unknown> };
      pets_draft: unknown;
    };
    expect(property.pets_snapshot).toMatchObject({
      petsAllowed: true,
      reviewed: true,
      reviewed_by: "Ana (admin)",
      petPolicy: { allowed: true },
    });
    expect(property.pets_draft).toBeNull();
    expect(property.pets_snapshot.provider_pet_policy.text).toBe("Pets allowed");
    expect(String(property.pets_snapshot.petPolicy.text)).toContain("cada habitación");
    expect(ctx.mailer.sendPublished).toHaveBeenCalledWith(expect.objectContaining({ kind: "initial" }));
  });

  it("post-publish dog policy edits apply live: submit is a no-op, notify dog_policy is throttled", async () => {
    const ctx = await claimed();
    const userId = ctx.store.state.sites[0]?.user_id as number;
    ctx.store.state.maxPets.set(SITE_ID, { max_pets: 2, max_pets_unlimited: false, dog_policy_confirmed: true });
    await ctx.claims.submit(SITE_ID, { user_id: userId });
    await ctx.admin.approve(SITE_ID, ctx.actor, T0);
    const publishedSnapshot = ctx.store.state.properties[0]?.pets_snapshot;

    const view = await ctx.claims.submit(SITE_ID, { user_id: userId });
    expect(view).toMatchObject({ status: "approved", pets_changes_pending: false });
    expect(ctx.store.state.properties[0]?.pets_changes_pending).toBe(false);
    expect(ctx.store.state.properties[0]?.pets_snapshot).toEqual(publishedSnapshot);
    await expectCode(ctx.admin.approve(SITE_ID, ctx.actor, T0), "not_submitted");

    expect(await ctx.claims.notifyContentChange(SITE_ID, { user_id: userId, what: "dog_policy" }, T0)).toEqual({ ok: true });
    await ctx.claims.notifyContentChange(SITE_ID, { user_id: userId, what: "dog_policy" }, new Date(T0.getTime() + 60_000));
    expect(ctx.mailer.sendAdminContentChange).toHaveBeenCalledTimes(1);
    expect(ctx.mailer.sendAdminContentChange).toHaveBeenCalledWith(expect.objectContaining({ what: "dog_policy" }));
  });

  it("emails the admin only on the transition into review, and a mail failure never fails submit", async () => {
    const ctx = await claimed();
    const userId = ctx.store.state.sites[0]?.user_id as number;
    ctx.mailer.sendAdminSubmitted.mockImplementationOnce(() => Promise.reject(new Error("smtp down")));
    const first = await ctx.claims.submit(SITE_ID, { user_id: userId });
    expect(first.status).toBe("submitted");
    expect(ctx.mailer.sendAdminSubmitted).toHaveBeenCalledTimes(1);
    expect(ctx.mailer.sendAdminSubmitted).toHaveBeenCalledWith({
      siteId: SITE_ID,
      siteName: "Hotel Sol",
      email: "reservas@hotelsol.es",
      kind: "initial",
    });

    // Repeated clicks while pending: no new email.
    const again = await ctx.claims.submit(SITE_ID, { user_id: userId });
    expect(again.status).toBe("submitted");
    expect(ctx.mailer.sendAdminSubmitted).toHaveBeenCalledTimes(1);
  });

  it("builds the admin 'enviada a revisión' email with type, hotel email and review queue link", async () => {
    const enqueue = vi.fn(() => Promise.resolve({ queued: true }));
    const previous = envs.NODE_ENV;
    Object.assign(envs, { NODE_ENV: "production" });
    try {
      const mailer = new ProviderClaimsMailerService({ enqueue } as never);
      await mailer.sendAdminSubmitted({ siteId: SITE_ID, siteName: "Hotel Sol", email: "reservas@hotelsol.es", kind: "initial" });
      const sent = (enqueue.mock.calls[0] as unknown as [{ to: string; subject: string; html: string }])[0];
      expect(sent.to).toBe(bookingAdminRecipients());
      expect(sent.subject).toBe("Ficha de hotel enviada a revisión: Hotel Sol");
      expect(sent.html).toContain("hotel importado (Nuitee)");
      expect(sent.html).toContain("reservas@hotelsol.es");
      expect(sent.html).toContain(`admRevisionAlojamientos.php?site_id=${SITE_ID}`);
    } finally {
      Object.assign(envs, { NODE_ENV: previous });
    }
  });

  it("notify-content-change checks ownership and the change kind", async () => {
    const ctx = await claimed();
    const userId = ctx.store.state.sites[0]?.user_id as number;
    await expectCode(ctx.claims.notifyContentChange(SITE_ID, { user_id: userId, what: "price" }), "invalid_what");
    await expectCode(ctx.claims.notifyContentChange(SITE_ID, { user_id: 1, what: "photos" }), "forbidden");
    expect(await ctx.claims.notifyContentChange(SITE_ID, { user_id: userId, what: "photos" })).toEqual({ ok: true });
    expect(ctx.mailer.sendAdminContentChange).toHaveBeenCalledTimes(1);
  });
});

describe("invitation cron", () => {
  it("decides reminders and expiry", () => {
    const row = {
      status: "invited" as const,
      used_at: null,
      expires_at: invitationExpiry(T0),
      reminders_sent: 0,
      last_sent_at: T0,
      created_at: T0,
    };
    expect(reminderAction(row, new Date(T0.getTime() + 2 * DAY))).toBe(REMINDER_ACTION.NONE);
    expect(reminderAction(row, new Date(T0.getTime() + 3 * DAY))).toBe(REMINDER_ACTION.REMIND);
    expect(reminderAction({ ...row, reminders_sent: 2 }, new Date(T0.getTime() + 6 * DAY))).toBe(REMINDER_ACTION.NONE);
    expect(reminderAction(row, new Date(T0.getTime() + 7 * DAY))).toBe(REMINDER_ACTION.EXPIRE);
  });

  it("rotates the token on each reminder and expires after 7 days", async () => {
    const ctx = await invited();
    const day3 = new Date(T0.getTime() + 3 * DAY);
    expect(await ctx.crons.runInvitations(day3)).toEqual({ reminded: 1, expired: 0, errors: 0 });
    const row = ctx.store.state.invitations[0];
    expect(row).toMatchObject({ reminders_sent: 1, last_sent_at: day3 });
    expect(row?.expires_at.getTime()).toBe(T0.getTime() + 7 * DAY);
    await expectCode(ctx.claims.verify({ token: ctx.token }, day3), "invalid_token");
    expect(await ctx.claims.verify({ token: ctx.tokens[1] }, day3)).toMatchObject({ site_id: SITE_ID });
    expect(ctx.mailer.sendInvitation).toHaveBeenLastCalledWith(expect.objectContaining({ reminder: true }));

    await ctx.crons.runInvitations(new Date(T0.getTime() + 6 * DAY));
    expect(row?.reminders_sent).toBe(2);
    expect(await ctx.crons.runInvitations(new Date(T0.getTime() + 6.5 * DAY))).toEqual({ reminded: 0, expired: 0, errors: 0 });
    expect(await ctx.crons.runInvitations(new Date(T0.getTime() + 7 * DAY))).toEqual({ reminded: 0, expired: 1, errors: 0 });
    expect(row?.status).toBe("expired");
  });
});

describe("pets mapping", () => {
  it("maps the wizard policy to a ProviderPetPolicy", () => {
    const labels = { sizes: new FakeClaimsStore().catalog.sizes, zones: [{ id: 2, name: "Terraza" }], max_pets: null, max_pets_unlimited: true };
    const result = petPolicyFromDraft(policy({ max_size_id: 3, deposit_required: true, deposit_amount: 50, deposit_return: "end_of_stay" }), labels);
    expect(result.weightLimit).toBe("Sin límite de tamaño");
    expect(result.terms).toContain("50 €");
    expect(result.text).toContain("Terraza");
    expect(result.text).toContain("sin límite de número");
  });
});

describe("weekly hotel sync keeps V4P data", () => {
  it("keeps a reviewed pets policy and the content extras", async () => {
    const { syncedContentSnapshot, syncedPetsSnapshot } = await import(
      "@/src/contexts/provider-reservations/services/provider-hotel-sync.service"
    );
    const hotel = {
      petsAllowed: true,
      petPolicy: { allowed: true, text: "new provider text" },
      name: "H",
    } as never;
    const reviewed = {
      petsAllowed: true,
      petPolicy: { allowed: true, text: "hotel policy" },
      reviewed: true,
      reviewed_by: "Ana",
    };
    const pets = syncedPetsSnapshot(reviewed, hotel) as {
      petPolicy: { text: string };
      provider_pet_policy: { text: string };
      reviewed: boolean;
    };
    expect(pets.petPolicy.text).toBe("hotel policy");
    expect(pets.provider_pet_policy.text).toBe("new provider text");
    expect(pets.reviewed).toBe(true);
    expect(syncedPetsSnapshot({ petsAllowed: true, petPolicy: {} }, hotel)).toEqual({
      petsAllowed: true,
      petPolicy: { allowed: true, text: "new provider text" },
    });
    expect(
      syncedContentSnapshot({ origin: "import", name: "old" }, hotel),
    ).toMatchObject({ origin: "import", name: "H" });
  });
});
