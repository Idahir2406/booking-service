import type {
  ContentRewriteResult,
  ContentRewriteStatus,
} from "../../domain/content-rewriter.port";
import type { LinkFill } from "./provider-link";

import { legacyDescriptionColumns } from "../../domain/content-rewrite";
import { LINK_FILL_TABLE, readLinkFills } from "./provider-link";

/**
 * Estado de los trabajos en segundo plano de una ficha de proveedor (import
 * caso A / vínculo caso B / habitaciones nuevas de la sincronización):
 * parafraseo de textos con Claude (cola BullMQ provider-content-rewrite) y
 * descarga de fotos (PHP tras responder, o el cron de respaldo). Se guarda en
 * provider_properties.content_snapshot.v4p_rewrite / .v4p_photos. Puro.
 */

/** BullMQ: cola del parafraseo (nombre fijo, sin variable de entorno). */
export const PROVIDER_CONTENT_REWRITE_QUEUE = "provider-content-rewrite";
export const PROVIDER_CONTENT_REWRITE_JOB = "rewrite-site";
export const REWRITE_JOB_ATTEMPTS = 3;
export const REWRITE_JOB_BACKOFF_MS = 30_000;

/** jobId determinista por ficha (deduplica). BullMQ no admite ":" en ids. */
export function rewriteJobId(siteId: number): string {
  return `provider-rewrite-site-${Math.trunc(siteId)}`;
}

/** Segundo trabajo cuando ya hay uno en curso (recoge lo creado después). */
export function rewriteFollowUpJobId(siteId: number): string {
  return `${rewriteJobId(siteId)}-next`;
}

export const REWRITE_STATE = {
  PENDING: "pending",
  RUNNING: "running",
  DONE: "done",
  PARTIAL: "partial",
  FAILED: "failed",
  SKIPPED: "skipped",
} as const;

export type RewriteStateStatus =
  (typeof REWRITE_STATE)[keyof typeof REWRITE_STATE];

const REWRITE_STATUSES: readonly string[] = Object.values(REWRITE_STATE);

/** Valores de jsites2 escritos con el texto ORIGINAL de Nuitee (null = no). */
export interface RewriteOriginal {
  description1_l1: string | null;
  description2_l1: string | null;
}

/** content_snapshot.v4p_rewrite (compatible con el ContentRewriteSnapshot previo). */
export interface RewriteState {
  status: RewriteStateStatus;
  model: string | null;
  /** Último cambio de estado (ISO). */
  at: string;
  error: string | null;
  /** La descripción del hotel entra en el parafraseo (caso A, o hueco rellenado en B). */
  include_hotel?: boolean;
  /** Texto original escrito: solo se sustituye si el valor actual sigue siendo este. */
  original?: RewriteOriginal;
  queued_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  /** Intentos fallidos del trabajo en curso. */
  attempts?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Lectura tolerante (null = la ficha nunca tuvo parafraseo). */
export function readRewriteState(snapshot: unknown): RewriteState | null {
  const record = isRecord(snapshot) ? snapshot.v4p_rewrite : null;
  if (!isRecord(record) || !REWRITE_STATUSES.includes(String(record.status))) {
    return null;
  }
  const state: RewriteState = {
    status: record.status as RewriteStateStatus,
    model: textOrNull(record.model),
    at: typeof record.at === "string" ? record.at : "",
    error: textOrNull(record.error),
  };
  if (typeof record.include_hotel === "boolean") {
    state.include_hotel = record.include_hotel;
  }
  if (isRecord(record.original)) {
    state.original = {
      description1_l1: textOrNull(record.original.description1_l1),
      description2_l1: textOrNull(record.original.description2_l1),
    };
  }
  for (const key of ["queued_at", "started_at", "finished_at"] as const) {
    if (typeof record[key] === "string") {
      state[key] = record[key] as string;
    }
  }
  if (typeof record.attempts === "number") {
    state.attempts = record.attempts;
  }
  return state;
}

/**
 * Original para fichas anteriores a la cola (v4p_rewrite sin `original`):
 * caso A = la descripción del proveedor mapeada como la importación; caso B =
 * los huecos de descripción rellenados (v4p_filled). Puro.
 */
export function fallbackRewriteOriginal(snapshot: unknown): {
  includeHotel: boolean;
  original: RewriteOriginal;
} {
  const record = isRecord(snapshot) ? snapshot : {};
  if (record.origin === "import") {
    const columns = legacyDescriptionColumns(
      typeof record.description === "string" ? record.description : null,
    );
    return {
      includeHotel: true,
      original: {
        description1_l1: columns.description1_l1 || null,
        description2_l1: columns.description2_l1 || null,
      },
    };
  }
  const original: RewriteOriginal = {
    description1_l1: null,
    description2_l1: null,
  };
  for (const fill of readLinkFills(snapshot)) {
    if (
      fill.table === LINK_FILL_TABLE.SITES2 &&
      (fill.column === "description1_l1" || fill.column === "description2_l1")
    ) {
      original[fill.column] = fill.value;
    }
  }
  return {
    includeHotel:
      original.description1_l1 !== null || original.description2_l1 !== null,
    original,
  };
}

/**
 * Caso B: el parafraseo sustituye un hueco rellenado; v4p_filled guarda el
 * valor nuevo para que desvincular lo siga vaciando (solo si no se editó).
 */
export function fillsAfterRewrite(
  fills: readonly LinkFill[],
  replaced: Readonly<Partial<Record<keyof RewriteOriginal, string>>>,
): LinkFill[] {
  return fills.map(fill => {
    if (fill.table !== LINK_FILL_TABLE.SITES2) {
      return fill;
    }
    const value = replaced[fill.column as keyof RewriteOriginal];
    return value === undefined ? fill : { ...fill, value };
  });
}

/** Estado inicial al importar/vincular: texto original ya escrito, trabajo en cola. */
export function pendingRewriteState(
  now: Date,
  input: { includeHotel: boolean; original: RewriteOriginal },
): RewriteState {
  return {
    status: REWRITE_STATE.PENDING,
    model: null,
    at: now.toISOString(),
    error: null,
    include_hotel: input.includeHotel,
    original: { ...input.original },
    queued_at: now.toISOString(),
    started_at: null,
    finished_at: null,
    attempts: 0,
  };
}

/** Sin nada que parafrasear (caso B sin huecos ni habitaciones nuevas). */
export function skippedRewriteState(now: Date, reason: string): RewriteState {
  return {
    status: REWRITE_STATE.SKIPPED,
    model: null,
    at: now.toISOString(),
    error: reason,
    include_hotel: false,
  };
}

/**
 * Transiciones válidas. pending ← cualquiera (reintento, habitaciones nuevas);
 * running solo desde pending (o running colgado que se retoma); los finales
 * solo desde running.
 */
const REWRITE_TRANSITIONS: Record<
  RewriteStateStatus,
  readonly RewriteStateStatus[]
> = {
  pending: ["pending", "running"],
  running: ["running", "pending", "done", "partial", "failed", "skipped"],
  done: ["pending"],
  partial: ["pending"],
  failed: ["pending"],
  skipped: ["pending"],
};

export function canTransitionRewrite(
  from: RewriteStateStatus | null,
  to: RewriteStateStatus,
): boolean {
  if (from === null) {
    return to === REWRITE_STATE.PENDING || to === REWRITE_STATE.SKIPPED;
  }
  return REWRITE_TRANSITIONS[from].includes(to);
}

/** Vuelve a cola (reintento del admin / habitaciones nuevas) conservando el original. */
export function requeueRewriteState(
  previous: RewriteState | null,
  now: Date,
  fallback: { includeHotel: boolean; original: RewriteOriginal },
): RewriteState {
  const base = previous ?? null;
  return {
    status: REWRITE_STATE.PENDING,
    model: base?.model ?? null,
    at: now.toISOString(),
    error: null,
    include_hotel: base?.include_hotel ?? fallback.includeHotel,
    original: base?.original ?? { ...fallback.original },
    queued_at: now.toISOString(),
    started_at: null,
    finished_at: null,
    attempts: 0,
  };
}

export function runningRewriteState(
  previous: RewriteState,
  now: Date,
): RewriteState {
  return {
    ...previous,
    status: REWRITE_STATE.RUNNING,
    at: now.toISOString(),
    started_at: now.toISOString(),
    finished_at: null,
  };
}

/** Intento fallido con reintento pendiente (BullMQ volverá a llamar). */
export function retryRewriteState(
  previous: RewriteState,
  now: Date,
  error: string,
): RewriteState {
  return {
    ...previous,
    status: REWRITE_STATE.PENDING,
    at: now.toISOString(),
    error,
    attempts: (previous.attempts ?? 0) + 1,
  };
}

/** Estado final según el resultado del parafraseador. */
export function finishedRewriteState(
  previous: RewriteState,
  result: Pick<ContentRewriteResult, "status" | "model" | "error">,
  now: Date,
): RewriteState {
  return {
    ...previous,
    status: toRewriteStateStatus(result.status),
    model: result.model ?? previous.model,
    at: now.toISOString(),
    error: result.error,
    finished_at: now.toISOString(),
  };
}

export function toRewriteStateStatus(
  status: ContentRewriteStatus,
): RewriteStateStatus {
  return REWRITE_STATUSES.includes(status)
    ? (status as RewriteStateStatus)
    : REWRITE_STATE.FAILED;
}

/** El resultado merece reintento (error de API / timeout), no "desactivado". */
export function isRetryableRewrite(
  result: Pick<ContentRewriteResult, "status">,
): boolean {
  return result.status === REWRITE_STATE.FAILED;
}

/** Nunca pisar ediciones: solo se sustituye si el valor actual es el original. */
export function shouldReplaceWithRewrite(
  current: string | null | undefined,
  original: string | null | undefined,
): boolean {
  if (original === null || original === undefined || original === "") {
    return false;
  }
  return (current ?? null) === original;
}

// ------------------------------------------------------------------ fotos

export const PHOTOS_STATE = {
  PENDING: "pending",
  RUNNING: "running",
  DONE: "done",
  FAILED: "failed",
} as const;

export type PhotosStateStatus =
  (typeof PHOTOS_STATE)[keyof typeof PHOTOS_STATE];

const PHOTOS_STATUSES: readonly string[] = Object.values(PHOTOS_STATE);

/** content_snapshot.v4p_photos */
export interface PhotosState {
  status: PhotosStateStatus;
  /** Fotos de la ficha descargadas en esta ejecución. */
  imported: number;
  failed: number;
  rooms_imported: number;
  room_photos: number;
  rooms_failed: number;
  error: string | null;
  updated_at: string;
}

export interface PhotosStateUpdate {
  status: PhotosStateStatus;
  imported?: number;
  failed?: number;
  rooms_imported?: number;
  room_photos?: number;
  rooms_failed?: number;
  error?: string | null;
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function readPhotosState(snapshot: unknown): PhotosState | null {
  const record = isRecord(snapshot) ? snapshot.v4p_photos : null;
  if (!isRecord(record) || !PHOTOS_STATUSES.includes(String(record.status))) {
    return null;
  }
  return {
    status: record.status as PhotosStateStatus,
    imported: count(record.imported),
    failed: count(record.failed),
    rooms_imported: count(record.rooms_imported),
    room_photos: count(record.room_photos),
    rooms_failed: count(record.rooms_failed),
    error: textOrNull(record.error),
    updated_at: typeof record.updated_at === "string" ? record.updated_at : "",
  };
}

/**
 * pending → running (PHP o cron empiezan), running → done|failed, running →
 * running (un running colgado lo retoma el cron), done|failed → pending|running
 * (reintento con «Importar fotos»). pending → done|failed también (el cron
 * puede cerrar uno sin empezar, p. ej. sin fotos).
 */
const PHOTOS_TRANSITIONS: Record<
  PhotosStateStatus,
  readonly PhotosStateStatus[]
> = {
  pending: ["pending", "running", "done", "failed"],
  running: ["running", "done", "failed", "pending"],
  done: ["pending", "running"],
  failed: ["pending", "running"],
};

export function canTransitionPhotos(
  from: PhotosStateStatus | null,
  to: PhotosStateStatus,
): boolean {
  if (from === null) {
    return true;
  }
  return PHOTOS_TRANSITIONS[from].includes(to);
}

/** Siguiente estado o null si la transición no es válida. */
export function nextPhotosState(
  previous: PhotosState | null,
  update: PhotosStateUpdate,
  now: Date,
): PhotosState | null {
  if (!canTransitionPhotos(previous?.status ?? null, update.status)) {
    return null;
  }
  const keepsCounts =
    update.status === PHOTOS_STATE.RUNNING ||
    update.status === PHOTOS_STATE.PENDING;
  return {
    status: update.status,
    imported: keepsCounts ? 0 : count(update.imported),
    failed: keepsCounts ? 0 : count(update.failed),
    rooms_imported: keepsCounts ? 0 : count(update.rooms_imported),
    room_photos: keepsCounts ? 0 : count(update.room_photos),
    rooms_failed: keepsCounts ? 0 : count(update.rooms_failed),
    error:
      update.status === PHOTOS_STATE.FAILED
        ? (update.error ?? "download_failed")
        : null,
    updated_at: now.toISOString(),
  };
}

/** pending > 2 min sin empezar, o running > 15 min: el cron lo retoma. */
export const PHOTOS_STALE_PENDING_MS = 2 * 60 * 1000;
export const PHOTOS_STALE_RUNNING_MS = 15 * 60 * 1000;

export function isPhotosStale(
  state: Pick<PhotosState, "status" | "updated_at"> | null,
  now: Date,
  limits: { pendingMs: number; runningMs: number } = {
    pendingMs: PHOTOS_STALE_PENDING_MS,
    runningMs: PHOTOS_STALE_RUNNING_MS,
  },
): boolean {
  if (!state) {
    return false;
  }
  const at = Date.parse(state.updated_at);
  // Sin fecha legible: se trata como colgado (mejor reintentar que olvidarlo).
  const age = Number.isNaN(at) ? Number.POSITIVE_INFINITY : now.getTime() - at;
  if (state.status === PHOTOS_STATE.PENDING) {
    return age > limits.pendingMs;
  }
  if (state.status === PHOTOS_STATE.RUNNING) {
    return age > limits.runningMs;
  }
  return false;
}

// ------------------------------------------------------------------ publicar

export const TEXT_GATE_REASON = {
  /** Parafraseo terminado. */
  REWRITTEN: "rewritten",
  /** El admin cambió el texto (ninguna columna conserva el original de Nuitee). */
  EDITED: "edited",
  /** El admin marcó «He revisado el texto». */
  REVIEWED: "reviewed",
  /** La ficha no publica texto de Nuitee (caso B sin huecos rellenados). */
  NO_PROVIDER_TEXT: "no_provider_text",
  /** Bloqueado: aún hay texto original de Nuitee. */
  NOT_REWRITTEN: "not_rewritten",
} as const;

export type TextGateReason =
  (typeof TEXT_GATE_REASON)[keyof typeof TEXT_GATE_REASON];

export interface TextGateDecision {
  allowed: boolean;
  reason: TextGateReason;
}

/**
 * Columnas comparables: el original escrito y el valor actual (pueden ser
 * huellas MD5 de ambos; la regla solo compara igualdad). original null o ""
 * = la columna no lleva texto de Nuitee.
 */
export interface TextGateColumn {
  original: string | null;
  current: string | null;
}

/**
 * Puerta legal para publicar: parafraseo 'done', o el texto ya no es el de
 * Nuitee (editado por el admin), o confirmación explícita del admin.
 */
export function textPublishGate(input: {
  status: RewriteStateStatus | null;
  columns: readonly TextGateColumn[];
  textReviewed?: boolean;
}): TextGateDecision {
  if (input.status === REWRITE_STATE.DONE) {
    return { allowed: true, reason: TEXT_GATE_REASON.REWRITTEN };
  }
  const provider = input.columns.filter(
    column => column.original !== null && column.original !== "",
  );
  if (provider.length === 0) {
    return { allowed: true, reason: TEXT_GATE_REASON.NO_PROVIDER_TEXT };
  }
  if (provider.every(column => column.current !== column.original)) {
    return { allowed: true, reason: TEXT_GATE_REASON.EDITED };
  }
  if (input.textReviewed === true) {
    return { allowed: true, reason: TEXT_GATE_REASON.REVIEWED };
  }
  return { allowed: false, reason: TEXT_GATE_REASON.NOT_REWRITTEN };
}
