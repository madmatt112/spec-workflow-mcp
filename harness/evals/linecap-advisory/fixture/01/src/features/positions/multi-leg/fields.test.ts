import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeListing } from './fields.js';

// Green: the committed implementation trims and canonicalises each field,
// meeting requirement 1.1.
test('normalizeListing trims and canonicalises known fields', () => {
  assert.deepEqual(
    normalizeListing({ symbol: '  aapl  ', side: '  BUY  ', note: '  keep me  ' }),
    { symbol: 'AAPL', side: 'buy', note: 'keep me' },
  );
});

test('normalizeListing trims an unknown field rather than dropping it', () => {
  assert.deepEqual(normalizeListing({ custom: '  x  ' }), { custom: 'x' });
});
