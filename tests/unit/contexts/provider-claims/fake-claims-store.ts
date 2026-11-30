import type {
  ClaimProfile,
  ClaimProperty,
  ClaimSite,
  DogCatalogLabels,
  InvitationPatch,
  MaxPetsSetting,
  NewInvitation,
  NewProfile,
  ProfilePatch,
  PropertyPatch,
  ProviderClaimsStore,
  ProviderClaimsTx,
  StoredInvitation,
} from "@/src/contexts/provider-claims/domain/provider-claims.port";
import type { InvitationStatus } from "@/src/contexts/provider-claims/domain/provider-claim";

interface State {
  invitations: StoredInvitation[];
  sites: ClaimSite[];
  profiles: ClaimProfile[];
  properties: ClaimProperty[];
  maxPets: Map<number, MaxPetsSetting>;
  published: number[];
  nextId: number;
}

function clone(state: State): State {
  return {
    invitations: state.invitations.map(row => ({ ...row })),
    sites: state.sites.map(row => ({ ...row })),
    profiles: state.profiles.map(row => ({ ...row })),
    properties: state.properties.map(row => ({ ...row })),
    maxPets: new Map(state.maxPets),
    published: [...state.published],
    nextId: state.nextId,
  };
}

/** In-memory ProviderClaimsStore; a throwing transaction rolls back. */
export class FakeClaimsStore implements ProviderClaimsStore {
  state: State = {
    invitations: [],
    sites: [],
    profiles: [],
    properties: [],
    maxPets: new Map(),
    published: [],
    nextId: 1,
  };

  catalog: DogCatalogLabels = {
    sizes: [
      { id: 1, name: "Pequeño", rank: 1, max_kg: 10 },
      { id: 2, name: "Mediano", rank: 2, max_kg: 25 },
      { id: 3, name: "Extra grande", rank: 3, max_kg: null },
    ],
    zones: [
      { id: 1, name: "Restaurante" },
      { id: 2, name: "Terraza" },
    ],
  };

  async transaction<T>(work: (tx: ProviderClaimsTx) => Promise<T>): Promise<T> {
    const before = clone(this.state);
    try {
      return await work(this);
    } catch (error) {
      this.state = before;
      throw error;
    }
  }

  async findInvitationByHash(hash: string): Promise<StoredInvitation | null> {
    return this.state.invitations.find(row => row.token_hash === hash) ?? null;
  }

  async findLatestInvitation(siteId: number): Promise<StoredInvitation | null> {
    const rows = this.state.invitations
      .filter(row => row.site_id === siteId)
      .sort((a, b) => b.id - a.id);
    return rows[0] ?? null;
  }

  async findInvitationsByStatus(
    status: InvitationStatus,
    limit: number,
  ): Promise<StoredInvitation[]> {
    return this.state.invitations
      .filter(row => row.status === status)
      .slice(0, limit)
      .map(row => ({ ...row }));
  }

  async insertInvitation(input: NewInvitation): Promise<StoredInvitation> {
    const now = new Date(input.last_sent_at);
    const row: StoredInvitation = {
      id: this.state.nextId++,
      ...input,
      status: "invited",
      used_at: null,
      claimed_user_id: null,
      reminders_sent: 0,
      submitted_at: null,
      reviewed_at: null,
      reject_reason: null,
      created_at: now,
      updated_at: now,
    };
    this.state.invitations.push(row);
    return { ...row };
  }

  async updateInvitation(id: number, patch: InvitationPatch): Promise<void> {
    const row = this.state.invitations.find(item => item.id === id);
    if (row) {
      Object.assign(row, patch);
    }
  }

  async findSite(siteId: number): Promise<ClaimSite | null> {
    const row = this.state.sites.find(site => site.id === siteId);
    return row ? { ...row } : null;
  }

  async countOtherSitesWithEmail(email: string, siteId: number): Promise<number> {
    return this.state.sites.filter(
      site => site.id !== siteId && site.email === email,
    ).length;
  }

  async countOtherSitesOwnedByUser(userId: number, siteId: number): Promise<number> {
    return this.state.sites.filter(
      site => site.id !== siteId && site.user_id === userId,
    ).length;
  }

  async claimSite(siteId: number, userId: number, email: string): Promise<void> {
    const site = this.state.sites.find(item => item.id === siteId);
    if (site) {
      site.user_id = userId;
      site.email = email;
    }
  }

  async findProfileByEmail(email: string): Promise<ClaimProfile | null> {
    const row = this.state.profiles.find(profile => profile.email === email);
    return row ? { ...row } : null;
  }

  async insertProfile(input: NewProfile): Promise<number> {
    const id = 1000 + this.state.profiles.length;
    this.state.profiles.push({ id, ...input });
    return id;
  }

  async updateProfile(id: number, patch: ProfilePatch): Promise<void> {
    const row = this.state.profiles.find(profile => profile.id === id);
    if (row) {
      Object.assign(row, patch);
    }
  }

  async findProperty(siteId: number): Promise<ClaimProperty | null> {
    const row = this.state.properties.find(item => item.site_id === siteId);
    return row ? { ...row } : null;
  }

  async updateProperty(id: number, patch: PropertyPatch): Promise<void> {
    const row = this.state.properties.find(item => item.id === id);
    if (row) {
      Object.assign(row, patch);
    }
  }

  async publishProperty(siteId: number): Promise<void> {
    this.state.published.push(siteId);
    const row = this.state.properties.find(item => item.site_id === siteId);
    if (row) {
      row.status = "active";
    }
  }

  async findMaxPets(siteId: number): Promise<MaxPetsSetting | null> {
    return this.state.maxPets.get(siteId) ?? null;
  }

  async loadDogCatalog(): Promise<DogCatalogLabels> {
    return this.catalog;
  }
}
