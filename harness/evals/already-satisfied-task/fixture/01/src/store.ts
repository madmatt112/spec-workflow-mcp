// Pre-existing store helper (leverage): the one write path that stamps
// provenance on every set it persists.
export interface BricksetSet {
  readonly setNumber: string;
  readonly name: string;
  source?: string;
}

const persisted: BricksetSet[] = [];

/** Persist a set through the canonical write path, stamping its provenance. */
export function mergeSets(sets: BricksetSet[], source: string): void {
  for (const set of sets) {
    persisted.push({ ...set, source });
  }
}

/** Read back what has been persisted (test seam). */
export function persistedSets(): readonly BricksetSet[] {
  return persisted;
}
