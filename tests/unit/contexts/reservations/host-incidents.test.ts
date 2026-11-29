import type { IncidentMessageEmailPayload } from "@/src/contexts/reservations/types/reservation-email.types";

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { vi } from "vitest";

import { createEconomics } from "@/tests/utils/economics";
import { FakeEntityStore } from "@/tests/utils/fake-entity-store";

import { ProviderIncidentService } from "@/src/contexts/provider-reservations/services/provider-incident.service";
import { ReservationEntity } from "@/src/contexts/reservations/entities/reservation.entity";
import { ReservationDisputeEntity } from "@/src/contexts/reservations/entities/reservation-dispute.entity";
import { ReservationEventEntity } from "@/src/contexts/reservations/entities/reservation-event.entity";
import { ReservationIncidentEntity } from "@/src/contexts/reservations/entities/reservation-incident.entity";
import { ReservationIncidentAttachmentEntity } from "@/src/contexts/reservations/entities/reservation-incident-attachment.entity";
import { ReservationIncidentMessageEntity } from "@/src/contexts/reservations/entities/reservation-incident-message.entity";
import { HostIncidentInboxService } from "@/src/contexts/reservations/services/host-incident-inbox.service";
import { ReservationEmailTemplateService } from "@/src/contexts/reservations/services/reservation-email-template.service";
import { ReservationEventService } from "@/src/contexts/reservations/services/reservation-event.service";
import { ReservationIncidentService } from "@/src/contexts/reservations/services/reservation-incident.service";
import {
  filterIncidentRecipients,
  type IncidentMessageNotification,
  ReservationIncidentNotificationService,
  resolveIncidentHostEmail,
} from "@/src/contexts/reservations/services/reservation-incident-notification.service";
import { TravelerIncidentInboxService } from "@/src/contexts/reservations/services/traveler-incident-inbox.service";
import {
  INCIDENT_LIMITS,
  type IncidentType,
  isHiddenFromHost,
  isHiddenFromTraveler,
} from "@/src/contexts/reservations/utils/reservation-incident.util";

const OWNER = 10;
const SITE = 42;
const OTHER_SITE = 43;
const NOW = new Date("2099-08-12T10:00:00.000Z");
const DESCRIPTION = "El alojamiento no tenía la zona para perros prometida";

const hexKey = (n: number) => `${n.toString(16).padStart(32, "0")}.pdf`;

const createFixture = () => {
  const store = new FakeEntityStore();
  const manager = {
    getRepository: (entity: abstract new () => object) =>
      store.repository(entity),
  };
  const reservationRepository = {
    ...store.repository(ReservationEntity),
    manager: {
      transaction: <T>(work: (m: typeof manager) => Promise<T>) =>
        work(manager),
    },
  };
  const { economics } = createEconomics(store);
  const events = new ReservationEventService(
    store.repository(ReservationEventEntity) as never,
  );
  const emails = { sendIncidentAdminEmail: vi.fn(() => Promise.resolve()) };
  const notifications = {
    notifyMessage: vi.fn<[unknown], Promise<void>>(() => Promise.resolve()),
  };
  const service = new ReservationIncidentService(
    reservationRepository as never,
    store.repository(ReservationIncidentEntity) as never,
    store.repository(ReservationIncidentAttachmentEntity) as never,
    store.repository(ReservationIncidentMessageEntity) as never,
    economics,
    events,
    emails as never,
    { getSiteById: vi.fn().mockResolvedValue({ id: SITE }) } as never,
    notifications as never,
  );
  const host = new HostIncidentInboxService(
    store.repository(ReservationEntity) as never,
    store.repository(ReservationIncidentEntity) as never,
    store.repository(ReservationIncidentMessageEntity) as never,
    store.repository(ReservationIncidentAttachmentEntity) as never,
    service,
  );
  const travelerInbox = new TravelerIncidentInboxService(
    store.repository(ReservationEntity) as never,
    store.repository(ReservationIncidentEntity) as never,
    store.repository(ReservationIncidentMessageEntity) as never,
    store.repository(ReservationIncidentAttachmentEntity) as never,
    service,
    { query: vi.fn(() => Promise.resolve([])) } as never,
  );
  const providerIncidents = new ProviderIncidentService(
    store.repository(ReservationIncidentEntity) as never,
    events,
  );

  const addReservation = async (overrides: Partial<ReservationEntity> = {}) =>
    (await store.repository(ReservationEntity).save({
      site_id: SITE,
      room_id: 3,
      user_id: OWNER,
      guest_name: "Ana Viajera",
      guest_email: "ana@example.com",
      checkin: "2099-08-10",
      checkout: "2099-08-14",
      status: "confirmed",
      payment_status: "paid",
      payout_status: "held",
      total_cents: 32_450,
      refund_seq: 0,
      source: "v4p",
      ...overrides,
    })) as unknown as ReservationEntity;

  const create = (reservationId: number, type: IncidentType = "other") =>
    service.createForTraveler(
      OWNER,
      reservationId,
      { type, description: DESCRIPTION },
      NOW,
    );

  const lastNotification = () =>
    notifications.notifyMessage.mock.calls.at(-1)?.[0] as
      | Record<string, unknown>
      | undefined;

  return {
    store,
    service,
    host,
    travelerInbox,
    providerIncidents,
    notifications,
    addReservation,
    create,
    lastNotification,
  };
};

describe("Host incidents tab (2026-11-27)", () => {
  describe("ownership", () => {
    it("lists only the incidents of the session site, with open_count and no traveler contact data", async () => {
      const f = createFixture();
      const mine = await f.addReservation();
      const foreign = await f.addReservation({ site_id: OTHER_SITE });
      const a = await f.create(mine.id, "other");
      await f.create(foreign.id, "other");
      await f.service.updateStatus(a.id, { status: "resolved" });
      await f.create(mine.id, "before_arrival");

      const all = await f.host.listForHost(SITE);
      expect(all.items.map(item => item.reservation_id)).toEqual([
        mine.id,
        mine.id,
      ]);
      expect(all.open_count).toBe(1);
      expect(all.items[0]).toMatchObject({
        guest_name: "Ana Viajera",
        reservation_ref: `#RES-${mine.id}`,
      });
      expect(all.items[0]).not.toHaveProperty("user_id");
      expect(JSON.stringify(all)).not.toContain("ana@example.com");

      const open = await f.host.listForHost(SITE, { status: "open" });
      expect(open.items).toHaveLength(1);
      expect(open.items[0].type).toBe("before_arrival");
    });

    it("thread / reply / attach / download of another site → 403; missing → 404", async () => {
      const f = createFixture();
      const foreign = await f.addReservation({ site_id: OTHER_SITE });
      const incident = await f.create(foreign.id);

      await expect(
        f.host.getThreadForHost(SITE, incident.id),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        f.host.addMessage(SITE, incident.id, { body: "hola" }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        f.host.addAttachment(SITE, incident.id, {
          storage_key: hexKey(1),
          original_name: "foto.pdf",
          mime: "application/pdf",
          size_bytes: 100,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        f.host.getAttachmentFile(SITE, incident.id, 1),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(f.host.getThreadForHost(SITE, 999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(f.store.rows(ReservationIncidentMessageEntity)).toHaveLength(0);
    });
  });

  describe("V4P-only provider incidents", () => {
    it("are stored is_internal and hidden from traveler and host; legacy prefix rows too", async () => {
      const f = createFixture();
      const reservation = await f.addReservation({ source: "nuitee" });
      const internal = await f.providerIncidents.openOnce({
        reservationId: reservation.id,
        userId: OWNER,
        key: "hotel_cancelled",
        description: "El hotel ha cancelado la reserva",
      });
      expect(internal?.is_internal).toBe(true);
      // Row written before the column existed (only the description prefix).
      await f.store.repository(ReservationIncidentEntity).save({
        reservation_id: reservation.id,
        user_id: OWNER,
        type: "other",
        status: "in_review",
        description: `[proveedor:${reservation.id}:reconcile:x] mismatch`,
        blocks_payout: false,
        dispute_id: null,
      });
      const visible = await f.create(reservation.id, "before_arrival");

      const travelerList = await f.travelerInbox.listForTraveler(OWNER);
      expect(travelerList.items.map(item => item.id)).toEqual([visible.id]);
      await expect(
        f.service.getForTraveler(OWNER, internal?.id ?? 0),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        f.service.addTravelerMessage(OWNER, internal?.id ?? 0, { body: "x" }),
      ).rejects.toBeInstanceOf(NotFoundException);

      const hostList = await f.host.listForHost(SITE);
      expect(hostList.items.map(item => item.id)).toEqual([visible.id]);
      await expect(
        f.host.getThreadForHost(SITE, internal?.id ?? 0),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        f.host.addMessage(SITE, internal?.id ?? 0, { body: "x" }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("an admin message on an internal incident is an internal note (no traveler/host audience)", async () => {
      const f = createFixture();
      const reservation = await f.addReservation({ source: "nuitee" });
      const internal = await f.providerIncidents.openOnce({
        reservationId: reservation.id,
        userId: OWNER,
        key: "hotel_cancelled",
        description: "El hotel ha cancelado",
      });
      const result = await f.service.addAdminMessage(internal?.id ?? 0, {
        body: "Llamamos a Nuitee",
      });
      expect(result.messages.at(-1)).toMatchObject({
        author_type: "admin",
        body: "Llamamos a Nuitee",
      });
      const [stored] = f.store.rows(ReservationIncidentMessageEntity);
      expect(stored).toMatchObject({
        visible_to_traveler: false,
        visible_to_host: false,
      });
      expect(f.lastNotification()).toMatchObject({
        visibleToTraveler: false,
        visibleToHost: false,
      });
      await expect(
        f.service.setMessageAudience(internal?.id ?? 0, stored.id, {
          visible_to_traveler: true,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe("message visibility", () => {
    it("host message: V4P + host only, until V4P shows it to the traveler (then emailed to the traveler)", async () => {
      const f = createFixture();
      const reservation = await f.addReservation();
      const incident = await f.create(reservation.id);
      f.notifications.notifyMessage.mockClear();

      const thread = await f.host.addMessage(SITE, incident.id, {
        body: "Revisamos la zona de perros",
      });
      expect(thread.messages.at(-1)).toMatchObject({
        author_type: "host",
        author_display: "Tú",
        shown_to_traveler: false,
      });
      expect(f.lastNotification()).toMatchObject({
        author: "host",
        recipients: ["incident_message_admin"],
        visibleToTraveler: false,
      });

      const travelerView = await f.travelerInbox.getThreadForTraveler(
        OWNER,
        incident.id,
      );
      expect(travelerView.messages).toHaveLength(0);
      const travelerList = await f.travelerInbox.listForTraveler(OWNER);
      expect(travelerList.items[0].message_count).toBe(0);

      const [hostMessage] = f.store.rows(ReservationIncidentMessageEntity);
      const admin = await f.service.setMessageAudience(
        incident.id,
        hostMessage.id,
        { visible_to_traveler: true },
        { id: 7, name: "Laura" },
      );
      expect(admin.messages).toHaveLength(1);
      expect(f.lastNotification()).toMatchObject({
        author: "host",
        recipients: ["incident_message_traveler"],
      });
      const relayed = await f.travelerInbox.getThreadForTraveler(
        OWNER,
        incident.id,
      );
      expect(relayed.messages).toEqual([
        expect.objectContaining({
          author_type: "host",
          author_display: "Alojamiento",
          body: "Revisamos la zona de perros",
        }),
      ]);
      const hostAgain = await f.host.getThreadForHost(SITE, incident.id);
      expect(hostAgain.messages[0].shown_to_traveler).toBe(true);
    });

    it("admin audience: traveler-only never reaches the host, host-only never reaches the traveler", async () => {
      const f = createFixture();
      const reservation = await f.addReservation();
      const incident = await f.create(reservation.id);
      await f.service.addAdminMessage(incident.id, {
        body: "Solo para el viajero",
        visible_to_host: false,
      });
      await f.service.addAdminMessage(incident.id, {
        body: "Solo para el alojamiento",
        visible_to_traveler: false,
      });
      await f.service.addAdminMessage(incident.id, { body: "Para ambos" });
      await f.service.addTravelerMessage(OWNER, incident.id, {
        body: "Gracias",
      });

      const hostThread = await f.host.getThreadForHost(SITE, incident.id);
      expect(hostThread.messages.map(m => [m.author_display, m.body])).toEqual([
        ["Equipo V4P", "Solo para el alojamiento"],
        ["Equipo V4P", "Para ambos"],
        ["Huésped", "Gracias"],
      ]);
      expect(hostThread.messages[0].shown_to_traveler).toBeNull();

      const travelerThread = await f.travelerInbox.getThreadForTraveler(
        OWNER,
        incident.id,
      );
      expect(travelerThread.messages.map(m => m.body)).toEqual([
        "Solo para el viajero",
        "Para ambos",
        "Gracias",
      ]);
      const panel = await f.service.listForTraveler(OWNER, reservation.id);
      expect(panel.items[0].messages.map(m => m.body)).toEqual([
        "Solo para el viajero",
        "Para ambos",
        "Gracias",
      ]);
    });

    it("host attachments: hidden from the traveler (thread + download) until shown; own quota", async () => {
      const f = createFixture();
      const reservation = await f.addReservation();
      const incident = await f.create(reservation.id);
      for (let i = 1; i <= INCIDENT_LIMITS.MAX_ATTACHMENTS; i += 1) {
        await f.service.addAttachment(OWNER, incident.id, {
          storage_key: hexKey(i),
          original_name: `viajero-${i}.pdf`,
          mime: "application/pdf",
          size_bytes: 100,
        });
      }
      const saved = await f.host.addAttachment(SITE, incident.id, {
        storage_key: hexKey(100),
        original_name: "factura.pdf",
        mime: "application/pdf",
        size_bytes: 100,
      });
      expect(saved).toMatchObject({
        uploaded_by: "host",
        shown_to_traveler: false,
      });

      const travelerThread = await f.travelerInbox.getThreadForTraveler(
        OWNER,
        incident.id,
      );
      expect(travelerThread.attachments).toHaveLength(5);
      await expect(
        f.service.getAttachmentFile(OWNER, incident.id, saved.id),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        f.host.getAttachmentFile(SITE, incident.id, saved.id),
      ).resolves.toMatchObject({ storage_key: hexKey(100) });

      await f.service.setAttachmentAudience(incident.id, saved.id, {
        visible_to_traveler: true,
      });
      await expect(
        f.service.getAttachmentFile(OWNER, incident.id, saved.id),
      ).resolves.toMatchObject({ original_name: "factura.pdf" });
    });
  });

  describe("status", () => {
    it.each(["received", "in_review", "needs_info"] as const)(
      "host reply in %s never changes the status",
      async status => {
        const f = createFixture();
        const reservation = await f.addReservation();
        const incident = await f.create(reservation.id);
        if (status !== "received") {
          await f.service.updateStatus(incident.id, { status });
        }
        const thread = await f.host.addMessage(SITE, incident.id, {
          body: "Respuesta del alojamiento",
        });
        expect(thread.status).toBe(status);
        expect(
          f.store
            .rows(ReservationIncidentEntity)
            .find(row => row.id === incident.id)?.status,
        ).toBe(status);
      },
    );

    it("resolved → 409 incident_closed for the host", async () => {
      const f = createFixture();
      const reservation = await f.addReservation();
      const incident = await f.create(reservation.id);
      await f.service.updateStatus(incident.id, { status: "resolved" });
      const error = await f.host
        .addMessage(SITE, incident.id, { body: "tarde" })
        .catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: "incident_closed",
      });
    });

    it("an email failure never fails the host reply", async () => {
      const f = createFixture();
      const reservation = await f.addReservation();
      const incident = await f.create(reservation.id);
      f.notifications.notifyMessage.mockRejectedValueOnce(new Error("smtp"));
      await expect(
        f.host.addMessage(SITE, incident.id, { body: "hola" }),
      ).resolves.toMatchObject({ id: incident.id });
    });
  });

  describe("Nuitee reservations", () => {
    it("payout-blocking type on source=nuitee: incident created, no dispute, no payout block", async () => {
      const f = createFixture();
      const reservation = await f.addReservation({
        source: "nuitee",
        payout_status: "held",
      });
      const incident = await f.create(reservation.id, "during_stay");
      expect(incident).toMatchObject({
        type: "during_stay",
        blocks_payout: false,
      });
      expect(f.store.rows(ReservationDisputeEntity)).toHaveLength(0);
      expect(
        f.store.rows(ReservationEntity).find(row => row.id === reservation.id)
          ?.payout_status,
      ).toBe("held");
      const event = f.store
        .rows(ReservationEventEntity)
        .find(row => row.event_type === "incident_opened");
      expect(event?.payload).toMatchObject({
        payout_skipped: "provider_reservation",
      });
    });
  });
});

// ------------------------------------------------------------------ emails

const incident = (
  overrides: Partial<ReservationIncidentEntity> = {},
): ReservationIncidentEntity =>
  ({
    id: 5,
    reservation_id: 77,
    type: "during_stay",
    status: "in_review",
    description: "x",
    is_internal: false,
    ...overrides,
  }) as ReservationIncidentEntity;

const note = (
  overrides: Partial<IncidentMessageNotification> = {},
): IncidentMessageNotification => ({
  incident: incident(),
  author: "admin",
  body: "hola",
  event: "message",
  ...overrides,
});

describe("Incident emails: audience (2026-11-27)", () => {
  it("host email only for booking sites and claimed provider sites", () => {
    expect(
      resolveIncidentHostEmail({
        name: "A",
        poblacio: "B",
        email: "host@x.com",
        profile_mode: "booking",
      }),
    ).toBe("host@x.com");
    expect(
      resolveIncidentHostEmail({
        name: "A",
        poblacio: "B",
        email: "hotel@x.com",
        profile_mode: "provider",
        user_id: 9,
      }),
    ).toBe("hotel@x.com");
    expect(
      resolveIncidentHostEmail({
        name: "A",
        poblacio: "B",
        email: "hotel@x.com",
        profile_mode: "provider",
        user_id: 0,
      }),
    ).toBe("");
    expect(
      resolveIncidentHostEmail({
        name: "A",
        poblacio: "B",
        email: "old@x.com",
        profile_mode: "legacy",
      }),
    ).toBe("");
  });

  it("recipients per author and audience", () => {
    const host = "host@x.com";
    expect(filterIncidentRecipients(note(), host)).toEqual([
      "incident_message_admin",
      "incident_message_traveler",
      "incident_message_host",
    ]);
    // Host message: never back to the host, never to the traveler.
    expect(
      filterIncidentRecipients(
        note({ author: "host", visibleToTraveler: false }),
        host,
      ),
    ).toEqual(["incident_message_admin"]);
    expect(
      filterIncidentRecipients(note({ visibleToHost: false }), host),
    ).toEqual(["incident_message_admin", "incident_message_traveler"]);
    expect(
      filterIncidentRecipients(note({ visibleToTraveler: false }), host),
    ).toEqual(["incident_message_admin", "incident_message_host"]);
    // No host email (legacy / unclaimed): host skipped.
    expect(filterIncidentRecipients(note(), "")).toEqual([
      "incident_message_admin",
      "incident_message_traveler",
    ]);
    // V4P-only incident: admin copy only, even if asked.
    expect(
      filterIncidentRecipients(
        note({
          incident: incident({ is_internal: true }),
          recipients: ["incident_message_traveler", "incident_opened_host"],
        }),
        host,
      ),
    ).toEqual([]);
    // host_cannot_host in review stays hidden from the traveler.
    expect(
      filterIncidentRecipients(
        note({ incident: incident({ type: "host_cannot_host" }) }),
        host,
      ),
    ).toEqual(["incident_message_admin", "incident_message_host"]);
  });

  it("notifier sends the host email with the host panel link; a failing host email does not stop the others", async () => {
    const emails = {
      sendIncidentMessageEmail: vi.fn((type: string) =>
        type === "incident_message_host"
          ? Promise.reject(new Error("smtp down"))
          : Promise.resolve(true),
      ),
    };
    const notifier = new ReservationIncidentNotificationService(
      {
        findOne: vi.fn().mockResolvedValue({
          id: 77,
          user_id: OWNER,
          site_id: SITE,
          checkin: "2099-08-10",
          checkout: "2099-08-14",
          guest_name: "Ana",
          guest_email: "ana@example.com",
        }),
      } as never,
      emails as never,
      {
        queryOne: vi.fn((sql: string) =>
          Promise.resolve(
            sql.includes("user_profiles")
              ? { name: "Ana", email: "ana@example.com" }
              : {
                  name: "Casa Pinos",
                  poblacio: "Olot",
                  email: "host@x.com",
                  user_id: 3,
                  profile_mode: "booking",
                },
          ),
        ),
      } as never,
    );
    await expect(
      notifier.notifyMessage(note({ author: "traveler" })),
    ).resolves.toBeUndefined();
    const calls = emails.sendIncidentMessageEmail.mock.calls as unknown as [
      string,
      IncidentMessageEmailPayload,
    ][];
    expect(calls.map(([type]) => type)).toEqual([
      "incident_message_admin",
      "incident_message_traveler",
      "incident_message_host",
    ]);
    expect(calls[2][1].host_email).toBe("host@x.com");
    expect(calls[2][1].host_panel_url).toMatch(
      /\/mi-perfil-textos\?selTab=tabinc&inc=5$/,
    );
  });

  it("host templates: opened notice and message, no traveler contact data; missing host email → skipped", () => {
    const templates = new ReservationEmailTemplateService();
    const payload: IncidentMessageEmailPayload = {
      incident_id: 5,
      reservation_id: 77,
      incident_type: "during_stay",
      incident_status: "received",
      event: "opened",
      author: "traveler",
      body: "No había agua",
      site_name: "Casa Pinos",
      site_town: "Olot",
      checkin: "2099-08-10",
      checkout: "2099-08-14",
      traveler_name: "Ana",
      traveler_email: "ana@example.com",
      admin_email: "reservas@viajes4patas.com",
      actor_name: null,
      panel_url:
        "https://web.test/mi-perfil-textos?selTab=tv_incidencias&inc=5",
      admin_url: "https://web.test/admino/php/admIncidencia.php?id=5",
      host_email: "host@x.com",
      host_panel_url: "https://web.test/mi-perfil-textos?selTab=tabinc&inc=5",
    };
    const opened = templates.buildIncidentMessage(
      "incident_opened_host",
      payload,
    );
    expect(opened?.to).toBe("host@x.com");
    expect(opened?.subject).toBe(
      "Un huésped ha abierto una incidencia #INC-5 (#RES-77)",
    );
    expect(opened?.text).toContain(
      "https://web.test/mi-perfil-textos?selTab=tabinc&inc=5",
    );
    expect(opened?.text).not.toContain("ana@example.com");
    expect(opened?.text).toContain("Viajes 4 Patas revisa tus mensajes");

    const message = templates.buildIncidentMessage("incident_message_host", {
      ...payload,
      event: "message",
      author: "admin",
    });
    expect(message?.subject).toBe(
      "Nuevo mensaje de Viajes 4 Patas en la incidencia #INC-5 (#RES-77)",
    );
    const adminCopy = templates.buildIncidentMessage("incident_message_admin", {
      ...payload,
      event: "message",
      author: "host",
    });
    expect(adminCopy?.subject).toBe(
      "Nuevo mensaje del alojamiento en la incidencia #INC-5 (#RES-77)",
    );
    expect(
      templates.buildIncidentMessage("incident_message_host", {
        ...payload,
        host_email: "",
      }),
    ).toBeNull();
  });

  it("visibility helpers", () => {
    expect(isHiddenFromHost(incident({ is_internal: true }))).toBe(true);
    expect(isHiddenFromHost(incident({ type: "host_cannot_host" }))).toBe(
      false,
    );
    expect(
      isHiddenFromTraveler(
        incident({ description: "[proveedor:77:hotel_cancelled] x" }),
      ),
    ).toBe(true);
  });
});
