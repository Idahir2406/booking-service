/**
 * Party of a reservation: `guests` is the total; `children_ages` are the
 * children counted in it (one age 0-17 each). Adults = guests - children.
 */
export interface ReservationParty {
  adults: number;
  children: number;
  children_ages: number[] | null;
}

export function validChildAges(
  ages: readonly unknown[] | null | undefined,
): number[] {
  return (ages ?? []).filter(
    (age): age is number =>
      typeof age === "number" && Number.isInteger(age) && age >= 0 && age <= 17,
  );
}

/** Columns stored on the reservation (adults, children, children_ages). */
export function reservationParty(
  guests: number,
  childrenAges: readonly unknown[] | null | undefined,
): ReservationParty {
  const ages = validChildAges(childrenAges);
  return {
    adults: Math.max(1, guests - ages.length),
    children: ages.length,
    children_ages: ages.length > 0 ? ages : null,
  };
}

function ageText(age: number): string {
  if (age === 0) {
    return "menos de 1 año";
  }
  return age === 1 ? "1 año" : `${age} años`;
}

/**
 * "2 adultos, 1 niño (5 años)" — or just the total ("3") when the
 * reservation predates children (no children_ages).
 */
export function formatParty(
  guests: number,
  childrenAges: readonly unknown[] | null | undefined,
): string {
  const ages = validChildAges(childrenAges);
  if (ages.length === 0) {
    return String(guests);
  }
  const adults = Math.max(1, guests - ages.length);
  const adultsText = adults === 1 ? "1 adulto" : `${adults} adultos`;
  const kidsText = ages.length === 1 ? "1 niño" : `${ages.length} niños`;
  return `${adultsText}, ${kidsText} (${ages.map(age => ageText(age)).join(", ")})`;
}
