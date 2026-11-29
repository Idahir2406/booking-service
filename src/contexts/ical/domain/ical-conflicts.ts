/** External busy range (inclusive last night) of a feed. */
export interface ExternalRange {
  external_uid: string;
  start_date: string;
  end_date: string;
}

/** v4p reservation holding nights (checkout exclusive). */
export interface ReservationRange {
  id: number;
  checkin: string;
  checkout: string;
}

export interface IcalConflict {
  external_uid: string;
  reservation_id: number;
  external_start: string;
  external_end: string;
  checkin: string;
  checkout: string;
}

/**
 * Imported ranges that share at least one night with a reservation that
 * holds inventory. Nights of a block: start..end; of a reservation:
 * checkin..checkout-1. Pure.
 */
export function findIcalConflicts(
  ranges: readonly ExternalRange[],
  reservations: readonly ReservationRange[],
): IcalConflict[] {
  const conflicts: IcalConflict[] = [];
  for (const range of ranges) {
    for (const reservation of reservations) {
      if (
        reservation.checkin <= range.end_date &&
        reservation.checkout > range.start_date
      ) {
        conflicts.push({
          external_uid: range.external_uid,
          reservation_id: reservation.id,
          external_start: range.start_date,
          external_end: range.end_date,
          checkin: reservation.checkin,
          checkout: reservation.checkout,
        });
      }
    }
  }
  return conflicts;
}
