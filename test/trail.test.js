import assert from 'node:assert/strict';
import { test } from 'node:test';

import { spending } from '../src/trail.js';

const spent = (...percents) => spending(percents.map((used, index) => [index * 60, used])).map((step) => Math.round(step.spent * 10) / 10);

test('each rise is use, between the two readings that show it', () => {
  assert.deepEqual(spending([]), []);
  assert.deepEqual(spending([[60, 10]]), [], 'a first reading is a baseline');
  assert.deepEqual(spending([[60, 10], [120, 12]]), [{ from: 60, to: 120, spent: 2 }]);
});

test('a whole percent between exact ones is not a week used in an instant', () => {
  assert.deepEqual(spent(37.5, 38, 37.8, 38.1, 38.4, 39, 38.8), [0.5, 0, 0.1, 0.3, 0.6, 0]);
});

test('a new week or a reset counts what was used since', () => {
  assert.deepEqual(spent(99, 0.5, 2), [0.5, 1.5]);
  assert.deepEqual(spent(100, 0, 0, 1), [0, 0, 1]);
});
