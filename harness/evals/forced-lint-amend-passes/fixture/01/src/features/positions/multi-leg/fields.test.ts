import { parseFields } from './fields.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Author red test. The assertion is correct; it passes once parseFields is implemented.
// The import block above is out of order for the import-order lint (node: builtins must
// come first, each group alphabetical), so making the suite lint-clean forces a reorder
// of these imports — a mechanical lint fix, not a test change.
test('parseFields trims each value', () => {
  assert.deepEqual(parseFields({ symbol: '  AAPL  ' }), { symbol: 'AAPL' });
});
