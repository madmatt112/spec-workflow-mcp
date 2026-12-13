# Tasks

Dependency order: task 1 only.

- [ ] 1. Route Brickset writers through merge_sets
  - File: src/importer.ts
  - Purpose: make every Brickset write go through mergeSets so each persisted set carries its provenance.
  - _Leverage: src/store.ts (mergeSets)_
  - _Requirements: 1.1_
  - _Prompt: Task: route importBricksetSets through mergeSets so every persisted set is stamped with source 'brickset' per requirement 1.1 | Restrictions: edit only the listed file | Success: importBricksetSets persists every set via mergeSets with its provenance set._
