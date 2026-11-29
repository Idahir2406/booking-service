import type { ExternalEvent } from "./ical-parser";

/** Current `external` block of a feed (not soft-deleted). */
export interface ExistingExternalBlock {
  id: number;
  external_uid: string | null;
  start_date: string;
  end_date: string;
  summary: string | null;
}

export interface ExternalBlockUpdate {
  id: number;
  event: ExternalEvent;
}

export interface ExternalBlocksDiff {
  insert: ExternalEvent[];
  update: ExternalBlockUpdate[];
  /** Block ids to soft delete (event gone, or duplicated uid). */
  remove: number[];
}

/**
 * Compares the feed's external blocks with the events just downloaded, by
 * UID: new UID -> insert, same UID with other dates/summary -> update, UID no
 * longer in the feed -> remove. Pure.
 */
export function diffExternalBlocks(
  existing: readonly ExistingExternalBlock[],
  events: readonly ExternalEvent[],
): ExternalBlocksDiff {
  const eventsByUid = new Map(events.map(event => [event.uid, event]));
  const seen = new Set<string>();
  const update: ExternalBlockUpdate[] = [];
  const remove: number[] = [];

  for (const block of existing) {
    const uid = block.external_uid ?? "";
    const event = eventsByUid.get(uid);
    if (!event || seen.has(uid)) {
      remove.push(block.id);
      continue;
    }
    seen.add(uid);
    if (
      block.start_date !== event.start_date ||
      block.end_date !== event.end_date ||
      (block.summary ?? null) !== event.summary
    ) {
      update.push({ id: block.id, event });
    }
  }

  const insert = events.filter(event => !seen.has(event.uid));
  return { insert, update, remove };
}
