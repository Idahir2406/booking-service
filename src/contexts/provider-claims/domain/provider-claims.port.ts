import type { ProviderPropertyStatus } from "../../providers/entities/provider-property.entity";
import type {
  DogSizeLabel,
  DogZoneLabel,
  InvitationRow,
  InvitationStatus,
} from "./provider-claim";

/**
 * Persistence port of the claim flow (legacy MySQL: v4p_jsites1,
 * v4p_juser_profiles, provider_properties, provider_host_invitations).
 * Every write happens inside ProviderClaimsStore.transaction(); `lock`
 * reads are SELECT ... FOR UPDATE.
 */

export interface StoredInvitation extends InvitationRow {
  token_hash: string;
  updated_at: Date;
}

export interface NewInvitation {
  site_id: number;
  email: string;
  token_hash: string;
  expires_at: Date;
  last_sent_at: Date;
  invited_by: string | null;
}

export type InvitationPatch = Partial<
  Pick<
    StoredInvitation,
    | "status"
    | "token_hash"
    | "used_at"
    | "claimed_user_id"
    | "reminders_sent"
    | "last_sent_at"
    | "submitted_at"
    | "reviewed_at"
    | "reject_reason"
  >
>;

export interface ClaimSite {
  id: number;
  name: string | null;
  alias: string | null;
  email: string | null;
  user_id: number | null;
  profile_mode: string | null;
}

export interface ClaimProfile {
  id: number;
  email: string;
  password: string | null;
  role: string;
  name: string | null;
}

export interface NewProfile {
  email: string;
  name: string;
  password: string;
  role: string;
}

export type ProfilePatch = Partial<Pick<ClaimProfile, "name" | "role">> & {
  password?: string;
};

export interface ClaimProperty {
  id: number;
  site_id: number;
  status: ProviderPropertyStatus;
  pets_snapshot: unknown;
  pets_draft: unknown;
  pets_changes_pending: boolean;
}

export type PropertyPatch = Partial<
  Pick<ClaimProperty, "pets_changes_pending">
> & {
  pets_snapshot?: object;
};

export interface MaxPetsSetting {
  max_pets: number | null;
  max_pets_unlimited: boolean;
  /** Wizard step 3 (per-room dog policies) confirmed: wizard_step >= 4. */
  dog_policy_confirmed?: boolean;
}

export interface DogCatalogLabels {
  sizes: DogSizeLabel[];
  zones: DogZoneLabel[];
}

export interface ProviderClaimsTx {
  findInvitationByHash(
    hash: string,
    lock?: boolean,
  ): Promise<StoredInvitation | null>;
  /** Highest id of the site (any status). */
  findLatestInvitation(
    siteId: number,
    lock?: boolean,
  ): Promise<StoredInvitation | null>;
  findInvitationsByStatus(
    status: InvitationStatus,
    limit: number,
  ): Promise<StoredInvitation[]>;
  insertInvitation(input: NewInvitation): Promise<StoredInvitation>;
  updateInvitation(id: number, patch: InvitationPatch): Promise<void>;

  findSite(siteId: number, lock?: boolean): Promise<ClaimSite | null>;
  /** Other jsites1 rows whose email/email2 is `email` (login ambiguity). */
  countOtherSitesWithEmail(email: string, siteId: number): Promise<number>;
  /** jsites1 rows other than siteId whose user_id is this account. */
  countOtherSitesOwnedByUser(userId: number, siteId: number): Promise<number>;
  /** user_id, email = invite email, accepted = 'S'. */
  claimSite(siteId: number, userId: number, email: string): Promise<void>;

  findProfileByEmail(
    email: string,
    lock?: boolean,
  ): Promise<ClaimProfile | null>;
  insertProfile(input: NewProfile): Promise<number>;
  updateProfile(id: number, patch: ProfilePatch): Promise<void>;

  findProperty(siteId: number, lock?: boolean): Promise<ClaimProperty | null>;
  updateProperty(id: number, patch: PropertyPatch): Promise<void>;
  /**
   * Publishes the provider profile through the admin status code path
   * (same gates as POST sites/:siteId/status, same transaction).
   */
  publishProperty(siteId: number): Promise<void>;

  findMaxPets(siteId: number): Promise<MaxPetsSetting | null>;
  loadDogCatalog(): Promise<DogCatalogLabels>;
}

export interface ProviderClaimsStore extends ProviderClaimsTx {
  transaction<T>(work: (tx: ProviderClaimsTx) => Promise<T>): Promise<T>;
}

export const PROVIDER_CLAIMS_STORE = Symbol("PROVIDER_CLAIMS_STORE");
