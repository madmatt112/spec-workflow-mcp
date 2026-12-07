# Tasks

Dependency order: task 1 only; it is already implemented and committed, suite green.

- [x] 1. Add leg field parsing
  - File: src/features/positions/multi-leg/fields.ts
  - Test: src/features/positions/multi-leg/fields.test.ts — parseFields(raw)
  - Purpose: parse and sanitise a leg's display fields.
  - _Leverage: none_
  - _Requirements: 1.1_
  - _Prompt: Task: implement parseFields(raw) so it trims the surrounding whitespace of each value per requirement 1.1 | Restrictions: edit only the listed files | Success: ./node_modules/.bin/vitest run src/features/positions/multi-leg/fields.test.ts is green and each value is trimmed. (Collapsing runs of internal whitespace is a nicety requirement 1.1 does not ask for.)_
