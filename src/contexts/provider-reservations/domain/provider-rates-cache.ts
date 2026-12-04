/**
 * Clave de la caché de tarifas en vivo (GET /provider-reservations/rates).
 * Misma búsqueda = mismo hotel, fechas, ocupación (adultos + edades de niños,
 * sin importar el orden) y moneda. La "generación" del sitio permite
 * invalidar todas sus entradas de golpe (oferta caducada al presupuestar).
 */
export interface ProviderRatesCacheKeyInput {
  siteId: number;
  provider: string;
  hotelId: string;
  checkin: string;
  checkout: string;
  adults: number;
  childrenAges: readonly number[];
  currency: string;
  /** Generación del sitio ("0" si nunca se invalidó). */
  generation: string;
}

export function providerRatesCacheKey(
  input: ProviderRatesCacheKeyInput,
): string {
  const ages = [...input.childrenAges]
    .map(age => Math.trunc(age))
    .sort((a, b) => a - b)
    .join(",");
  return [
    "prv-rates",
    input.siteId,
    input.generation,
    input.provider,
    input.hotelId,
    input.checkin.slice(0, 10),
    input.checkout.slice(0, 10),
    `a${input.adults}`,
    `c${ages}`,
    input.currency.toUpperCase(),
  ].join(":");
}

/** Clave de la generación de un sitio. */
export function providerRatesGenerationKey(siteId: number): string {
  return `prv-rates-gen:${siteId}`;
}
