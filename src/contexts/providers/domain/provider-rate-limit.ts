/**
 * Rate limiting del proveedor (HTTP 429): lectura de Retry-After y
 * decisiones de espera. Funciones puras (sin reloj ni timers) para poder
 * probarlas; el cliente HTTP y la sincronización semanal solo esperan lo que
 * devuelven.
 */

/**
 * Retry-After -> milisegundos de espera (>= 0) o null si falta / no es válido.
 * Acepta segundos ("120", "1.5") o fecha HTTP ("Wed, 21 Oct 2026 07:28:00 GMT");
 * una fecha ya pasada equivale a 0 (reintentar ya).
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs: number,
): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = value.trim();
  if (text === "") {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
  }
  // Una fecha HTTP siempre lleva letras (día/mes); evita que Date.parse
  // acepte números sueltos o basura como fecha.
  if (!/[a-z]/i.test(text)) {
    return null;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) {
    return null;
  }
  return Math.max(0, at - nowMs);
}

export interface RateLimitRetryInput {
  /** Reintentos ya hechos por 429 (0 = primer 429). */
  attempt: number;
  maxRetries: number;
  /** Retry-After leído (ms) o null si el proveedor no lo envía. */
  retryAfterMs: number | null;
  /** Espera acumulada ya consumida por esta llamada (ms). */
  waitedMs: number;
  /** Presupuesto total de espera de la llamada (ms). */
  maxTotalWaitMs: number;
  /** Base del backoff exponencial cuando no hay Retry-After. */
  baseBackoffMs: number;
}

/**
 * Espera (ms) antes de reintentar un 429, o null si hay que rendirse:
 * reintentos agotados o la espera pedida excede el presupuesto restante
 * (las llamadas interactivas nunca esperan más de maxTotalWaitMs).
 */
export function nextRateLimitWaitMs(input: RateLimitRetryInput): number | null {
  if (input.attempt >= input.maxRetries) {
    return null;
  }
  const wait =
    input.retryAfterMs ?? input.baseBackoffMs * 2 ** Math.max(0, input.attempt);
  if (input.waitedMs + wait > input.maxTotalWaitMs) {
    return null;
  }
  return Math.max(0, wait);
}

export interface SyncBackoffInput {
  /** 429 seguidos en esta ejecución (>= 1). */
  consecutive: number;
  retryAfterMs: number | null;
  baseMs: number;
  maxMs: number;
}

/**
 * Pausa de la sincronización semanal tras un 429: Retry-After si viene,
 * si no backoff exponencial base * 2^(n-1); siempre acotada a maxMs.
 */
export function syncBackoffMs(input: SyncBackoffInput): number {
  const exponential =
    input.baseMs * 2 ** Math.max(0, Math.min(20, input.consecutive - 1));
  const wait = input.retryAfterMs ?? exponential;
  return Math.max(0, Math.min(input.maxMs, wait));
}
