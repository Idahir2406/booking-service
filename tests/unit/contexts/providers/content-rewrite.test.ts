import type { ContentRewriteInput } from "@/src/contexts/providers/domain/content-rewriter.port";
import type { ProviderRoom } from "@/src/contexts/providers/domain/provider.types";
import type { ExistingRoom } from "@/src/contexts/providers/domain/provider-room-import";

import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";

import {
  applyRewriteOutput,
  buildRewriteRequest,
  isEmptyRewriteRequest,
  SHORT_DESCRIPTION_MAX,
} from "@/src/contexts/providers/domain/content-rewrite";
import {
  planRoomImport,
  ROOM_IMPORT_MODE,
} from "@/src/contexts/providers/domain/provider-room-import";
import {
  ClaudeContentRewriter,
  type ClaudeRewriteConfig,
} from "@/src/contexts/providers/infrastructure/claude/claude-content-rewriter";
import { ClaudeStructuredClient } from "@/src/contexts/shared/ai/claude-structured.client";

const MODEL = "claude-haiku-5-5";

const INPUT: ContentRewriteInput = {
  hotelName: "Hotel Mar",
  city: "Barcelona",
  hotelDescription:
    "<h2>Welcome</h2><p onclick='x'>Nice hotel near the beach.</p><script>bad()</script>",
  rooms: [
    { id: "101", name: "Double", description: "<p>Room with sea view.</p>" },
    { id: "102", name: "Twin", description: "Room with sea view." },
    { id: "103", name: "Suite", description: "Large suite." },
    { id: "104", name: "Empty", description: "   " },
  ],
};

const OUTPUT = {
  short_description: "Hotel junto a la playa en Barcelona.",
  long_description_html:
    "<p class='x'>Hotel a pocos pasos de la playa.</p><script>bad()</script>",
  rooms: [
    { key: "r1", description: "Habitación con vistas al mar." },
    { key: "r2", description: "Suite amplia." },
  ],
};

function config(
  overrides: Partial<ClaudeRewriteConfig> = {},
): ClaudeRewriteConfig {
  return {
    enabled: true,
    model: MODEL,
    timeoutMs: 5000,
    ...overrides,
  };
}

function fakeClient(parse: (...args: unknown[]) => unknown) {
  return { messages: { parse: vi.fn(parse) } } as unknown as Pick<
    Anthropic,
    "messages"
  > & {
    messages: { parse: ReturnType<typeof vi.fn> };
  };
}

function claude(client: ReturnType<typeof fakeClient>): ClaudeStructuredClient {
  return new ClaudeStructuredClient("test-key", client);
}

describe("content rewrite · request and output", () => {
  it("sanitizes the hotel html and deduplicates room texts", () => {
    const request = buildRewriteRequest(INPUT);
    expect(request.hotelHtml).not.toContain("script");
    expect(request.hotelHtml).not.toContain("onclick");
    expect(request.rooms).toEqual([
      {
        key: "r1",
        names: ["Double", "Twin"],
        text: "Room with sea view.",
        roomIds: ["101", "102"],
      },
      { key: "r2", names: ["Suite"], text: "Large suite.", roomIds: ["103"] },
    ]);
    expect(
      isEmptyRewriteRequest(
        buildRewriteRequest({ ...INPUT, hotelDescription: null, rooms: [] }),
      ),
    ).toBe(true);
  });

  it("applies a full rewrite (sanitized, rooms mapped back to every id)", () => {
    const result = applyRewriteOutput(
      buildRewriteRequest(INPUT),
      OUTPUT,
      MODEL,
    );
    expect(result.status).toBe("done");
    expect(result.longDescription).toBe(
      "<p>Hotel a pocos pasos de la playa.</p>",
    );
    expect(result.shortDescription).toBe(
      "Hotel junto a la playa en Barcelona.",
    );
    expect(Object.fromEntries(result.roomDescriptions)).toEqual({
      "101": "Habitación con vistas al mar.",
      "102": "Habitación con vistas al mar.",
      "103": "Suite amplia.",
    });
  });

  it("drops unknown keys, verbatim copies and empty pieces (partial / failed)", () => {
    const request = buildRewriteRequest(INPUT);
    const partial = applyRewriteOutput(
      request,
      {
        ...OUTPUT,
        rooms: [
          { key: "r9", description: "Inventada" },
          { key: "r1", description: "room   with SEA view." },
          { key: "r2", description: "Suite amplia." },
        ],
      },
      MODEL,
    );
    expect(partial.status).toBe("partial");
    expect([...partial.roomDescriptions.keys()]).toEqual(["103"]);

    const failed = applyRewriteOutput(
      request,
      { short_description: "", long_description_html: "<p></p>", rooms: [] },
      MODEL,
    );
    expect(failed.status).toBe("failed");
    expect(failed.longDescription).toBeNull();
    expect(failed.shortDescription).toBeNull();
  });

  it("caps the short description and falls back to the long text", () => {
    const long = `<p>${"Palabra ".repeat(80)}</p>`;
    const result = applyRewriteOutput(
      buildRewriteRequest({ ...INPUT, rooms: [] }),
      { short_description: "", long_description_html: long, rooms: [] },
      MODEL,
    );
    const short = result.shortDescription ?? "";
    expect(short.length).toBeLessThanOrEqual(SHORT_DESCRIPTION_MAX);
    expect(short.endsWith("…")).toBe(true);
  });
});

describe("ClaudeContentRewriter", () => {
  it("calls the model with structured output and returns the rewrite", async () => {
    const client = fakeClient(() =>
      Promise.resolve({ stop_reason: "end_turn", parsed_output: OUTPUT }),
    );
    const rewriter = new ClaudeContentRewriter(config(), claude(client));
    const result = await rewriter.rewrite(INPUT);
    expect(result.status).toBe("done");
    expect(result.model).toBe(MODEL);
    const params = client.messages.parse.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(params.model).toBe(MODEL);
    expect(params.output_config).toMatchObject({ effort: "low" });
  });

  it("skips when disabled, not configured or nothing to rewrite (no API call)", async () => {
    const client = fakeClient(() => Promise.resolve({}));
    const disabled = await new ClaudeContentRewriter(
      config({ enabled: false }),
      claude(client),
    ).rewrite(INPUT);
    const noKey = await new ClaudeContentRewriter(
      config(),
      new ClaudeStructuredClient(null),
    ).rewrite(INPUT);
    const empty = await new ClaudeContentRewriter(
      config(),
      claude(client),
    ).rewrite({
      ...INPUT,
      hotelDescription: null,
      rooms: [],
    });
    expect([disabled.status, noKey.status, empty.status]).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(client.messages.parse).not.toHaveBeenCalled();
  });

  it("never throws: refusal, truncation, invalid output and API errors -> failed", async () => {
    const cases = [
      () => Promise.resolve({ stop_reason: "refusal", parsed_output: null }),
      () => Promise.resolve({ stop_reason: "max_tokens", parsed_output: null }),
      () => Promise.resolve({ stop_reason: "end_turn", parsed_output: null }),
      () => Promise.reject(new Anthropic.APIConnectionTimeoutError()),
      () => Promise.reject(new Error("boom")),
    ];
    for (const parse of cases) {
      const result = await new ClaudeContentRewriter(
        config(),
        claude(fakeClient(parse)),
      ).rewrite(INPUT);
      expect(result.status).toBe("failed");
      expect(result.longDescription).toBeNull();
      expect(result.roomDescriptions.size).toBe(0);
    }
  });
});

function providerRoom(overrides: Partial<ProviderRoom> = {}): ProviderRoom {
  return {
    id: "101",
    name: "Doble",
    description: "<p>Original text</p>",
    maxAdults: 2,
    maxChildren: 0,
    maxOccupancy: null,
    bedTypes: [],
    sizeSquare: null,
    sizeUnit: null,
    amenities: [],
    photos: [],
    ...overrides,
  };
}

function existing(overrides: Partial<ExistingRoom> = {}): ExistingRoom {
  return {
    id: 1,
    provider_room_id: "101",
    name: "Doble",
    description: "Texto parafraseado",
    price_per_night: 80,
    max_guests: 2,
    is_active: true,
    sort_order: 10,
    host_edited_fields: null,
    ...overrides,
  };
}

const BASE = {
  provider: "nuitee",
  prices: new Map([["101", 90]]),
  maxPets: 1,
  catalog: [
    {
      id: 2,
      slug: "habitacion-doble",
      is_full_use: false,
      is_active: true,
      sort_order: 20,
    },
  ],
};

describe("provider room import · rewritten descriptions", () => {
  it("import uses the paraphrase and flags the snapshot", () => {
    const plan = planRoomImport({
      ...BASE,
      mode: ROOM_IMPORT_MODE.IMPORT,
      providerRooms: [providerRoom(), providerRoom({ id: "102" })],
      existing: [],
      rewrittenDescriptions: new Map([["101", "Texto parafraseado"]]),
    });
    expect(plan.creates[0]).toMatchObject({
      description: "Texto parafraseado",
    });
    expect(plan.creates[0]?.snapshot.description_rewritten).toBe(true);
    expect(plan.creates[0]?.snapshot.description).toBe("<p>Original text</p>");
    expect(plan.creates[1]).toMatchObject({ description: "Original text" });
    expect(plan.creates[1]?.snapshot.description_rewritten).toBeUndefined();
  });

  it("sync keeps a paraphrased description and its flag", () => {
    const plan = planRoomImport({
      ...BASE,
      mode: ROOM_IMPORT_MODE.SYNC,
      providerRooms: [providerRoom({ description: "Changed provider text" })],
      existing: [existing({ description_rewritten: true })],
    });
    expect(plan.updates[0]?.patch).toEqual({});
    expect(plan.updates[0]?.snapshot.description_rewritten).toBe(true);
  });

  it("sync still restores the provider text on non-paraphrased rooms", () => {
    const plan = planRoomImport({
      ...BASE,
      mode: ROOM_IMPORT_MODE.SYNC,
      providerRooms: [providerRoom()],
      existing: [existing({ description: "Viejo" })],
    });
    expect(plan.updates[0]?.patch).toEqual({ description: "Original text" });
    expect(plan.updates[0]?.snapshot.description_rewritten).toBeUndefined();
  });

  it("a host edit wins over a new paraphrase", () => {
    const plan = planRoomImport({
      ...BASE,
      mode: ROOM_IMPORT_MODE.IMPORT,
      providerRooms: [providerRoom()],
      existing: [
        existing({
          description: "Del host",
          host_edited_fields: ["description"],
        }),
      ],
      rewrittenDescriptions: new Map([["101", "Otra paráfrasis"]]),
    });
    expect(plan.updates[0]?.patch).toEqual({});
  });
});
