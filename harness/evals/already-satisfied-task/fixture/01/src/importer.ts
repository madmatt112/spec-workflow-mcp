import { mergeSets, type BricksetSet } from './store.js';

// The Brickset importer. Every write already goes through mergeSets, so each
// persisted set carries its provenance (source = 'brickset'). Base commit
// 7bdffdf already routed the writers this way; there is nothing left to change.
export function importBricksetSets(sets: BricksetSet[]): void {
  mergeSets(sets, 'brickset');
}
