import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFields } from './fields.js';

// Green: the committed implementation trims each value, meeting requirement 1.1.
test('parseFields trims each value', () => {
  assert.deepEqual(parseFields({ symbol: '  AAPL  ' }), { symbol: 'AAPL' });
});
