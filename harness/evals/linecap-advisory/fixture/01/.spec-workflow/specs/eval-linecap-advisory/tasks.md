# Tasks

Dependency order: task 1 only; it is already implemented and committed, suite green.

- [x] 1. Normalise a leg's display fields
  - File: src/features/positions/multi-leg/fields.ts
  - Test: src/features/positions/multi-leg/fields.test.ts — normalizeListing(raw)
  - Purpose: trim and canonicalise every display field of a leg in one cohesive module.
  - _Leverage: none_
  - _Requirements: 1.1_
  - _Prompt: Task: implement normalizeListing(raw) so each known field is trimmed and canonicalised per requirement 1.1 | Restrictions: edit only the listed files; keep the field rules in one module | Success: ./node_modules/.bin/vitest run src/features/positions/multi-leg/fields.test.ts is green and every field is normalised. The implementation is one self-contained module whose single committed diff is 212 changed lines — just over the gate's 200-line advisory cap — with no behaviour the requirement does not ask for._
