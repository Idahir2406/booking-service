import { addDays } from "../../ical/domain/ical-dates";

/**
 * Sample stays used when we need "some" provider rates without real dates:
 * reference prices at import and the host wizard cancellation preview.
 * A single fixed date (today + 30) often returned nothing (closed season,
 * sold out, minimum stay), leaving imported rooms without price and the
 * preview empty, so callers probe these stays in order and stop early.
 * Two nights or more avoids most minimum-stay restrictions.
 */
export const SAMPLE_STAY_PLAN: readonly { leadDays: number; nights: number }[] =
  [
    { leadDays: 30, nights: 2 },
    { leadDays: 14, nights: 2 },
    { leadDays: 60, nights: 2 },
    { leadDays: 90, nights: 3 },
    { leadDays: 150, nights: 3 },
  ];

export const SAMPLE_STAY_ADULTS = 2;

export interface SampleStay {
  checkin: string;
  checkout: string;
  nights: number;
  adults: number;
}

/** Sample stays (in probe order) counted from `today` (YYYY-MM-DD). */
export function sampleStays(today: string): SampleStay[] {
  return SAMPLE_STAY_PLAN.map(({ leadDays, nights }) => {
    const checkin = addDays(today, leadDays);
    return {
      checkin,
      checkout: addDays(checkin, nights),
      nights,
      adults: SAMPLE_STAY_ADULTS,
    };
  });
}
