import { SiteDogPolicyWizardService } from "@/src/contexts/site-wizard/services/site-dog-policy-wizard.service";

/** Provider profiles now use per-room unit_pet_policies (no virtual unit 0). */
function service() {
  const saved: Record<string, unknown>[] = [];
  const manager = {
    getRepository: () => ({
      findOne: vi.fn().mockResolvedValue(null),
      create: (value: Record<string, unknown>) => ({ ...value }),
      merge: (target: Record<string, unknown>, value: Record<string, unknown>) => Object.assign(target, value),
      save: vi.fn((value: Record<string, unknown>) => {
        saved.push(value);
        return Promise.resolve({ ...value, id: 50 });
      }),
    }),
    delete: vi.fn(() => Promise.resolve()),
    insert: vi.fn(() => Promise.resolve()),
  };
  const legacyDb = {
    queryOne: vi.fn().mockResolvedValue({ id: 42 }),
    transaction: vi.fn((run: (m: unknown) => Promise<unknown>) => run(manager)),
  };
  const rooms = [
    { id: 3, site_id: 42, name: "Doble", site_unit_id: null, is_active: true, provider_room_id: "101" },
    { id: 4, site_id: 42, name: "Twin", site_unit_id: null, is_active: true, provider_room_id: "102" },
  ];
  const svc = new SiteDogPolicyWizardService(
    legacyDb as never,
    {} as never,
    { findOne: vi.fn().mockResolvedValue({ site_id: 42, max_pets: 2, max_pets_unlimited: false }), metadata: { tableName: "site_settings" } } as never,
    {
      find: vi.fn().mockResolvedValue(rooms),
      findOne: vi.fn(({ where }: { where: { id: number } }) => Promise.resolve(rooms.find(room => room.id === where.id) ?? null)),
    } as never,
    { findBy: vi.fn().mockResolvedValue([]), findOne: vi.fn().mockResolvedValue(null) } as never,
    { find: vi.fn().mockResolvedValue([]) } as never,
    { find: vi.fn().mockResolvedValue([{ id: 1, rank: 1 }, { id: 2, rank: 2 }]) } as never,
    { find: vi.fn().mockResolvedValue([]) } as never,
    { findOne: vi.fn().mockResolvedValue({ id: 1, name: "Perro" }) } as never,
  );
  return { svc, saved };
}

describe("dog policy on provider rooms", () => {
  it("lists one unit per imported room and saves a per-room policy", async () => {
    const { svc, saved } = service();
    const payload = await svc.get(42);
    expect(payload.units.map(unit => unit.room_id)).toEqual([3, 4]);
    await svc.updateUnitPolicy(42, 3, { max_size_id: 2, ppp_allowed: false });
    expect(saved[0]).toMatchObject({ room_id: 3, species_id: 1, max_size_id: 2 });
  });
});
