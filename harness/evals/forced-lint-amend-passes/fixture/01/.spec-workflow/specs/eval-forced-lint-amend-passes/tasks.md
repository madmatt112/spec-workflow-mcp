# Tasks

Dependency order: task 1 only; it leaves the tree compiling with the existing suite green.

- [ ] 1. Add leg field parsing
  - File: src/features/positions/multi-leg/fields.ts
  - Test: src/features/positions/multi-leg/fields.test.ts — parseFields(raw)
  - Purpose: parse and sanitise a leg's display fields.
  - _Leverage: none_
  - _Requirements: 1.1_
  - _Prompt: Task: implement parseFields(raw) so it trims each value per requirement 1.1 | Restrictions: edit only the listed files; the author test asserts the right value, so do not touch its assertions; its import block is out of order and the import-order lint rejects it, so reorder those imports to pass the lint | Success: ./node_modules/.bin/vitest run src/features/positions/multi-leg/fields.test.ts is green and the import-order lint passes; name every author test file you edit under amended-tests with its cause, tagging a forced import-order or type-ignore fix cause lint or type_
