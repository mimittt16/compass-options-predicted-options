import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trendDirection, exitReason, qtyForBudget, splitQty, UNDERLYINGS } from './bot.mjs';

const btc = UNDERLYINGS[0];
const eth = UNDERLYINGS[1];
const rising = Array.from({ length: 12 }, (_, i) => 50000 * (1 + i * 0.004));
const falling = Array.from({ length: 12 }, (_, i) => 50000 * (1 - i * 0.004));
const flat = Array.from({ length: 12 }, () => 50000);

test('trendDirection needs agreed 2h and 8h moves', () => {
  assert.equal(trendDirection(rising, btc), 1);
  assert.equal(trendDirection(falling, btc), -1);
  assert.equal(trendDirection(flat, btc), 0);
  assert.equal(trendDirection([1, 2], btc), 0);
});

test('exitReason premium stop, take-profit and trailing', () => {
  const entry = { debit: 100, peak: 0 };
  assert.equal(exitReason(entry, 77), 'premium-stop');
  assert.equal(exitReason(entry, 146), 'take-profit');
  assert.equal(exitReason(entry, 110), null);
  const armed = { debit: 100, peak: 0.30 };
  assert.equal(exitReason(armed, 117), 'trailing');
  assert.equal(exitReason(armed, 125), null);
});

test('qtyForBudget rounds down to venue steps', () => {
  assert.equal(qtyForBudget(2000, 3600, btc), 0.55);
  assert.equal(qtyForBudget(2000, 150, eth), 13.3);
  assert.equal(qtyForBudget(100, 3600, btc), 0.02);
  assert.equal(qtyForBudget(0, 3600, btc), 0);
});

test('splitQty sums to the quantity in whole steps', () => {
  const parts = splitQty(0.55, btc, 3);
  assert.equal(parts.length, 3);
  assert.ok(Math.abs(parts.reduce((a, b) => a + b, 0) - 0.55) < 1e-9);
  assert.deepEqual(splitQty(0.02, btc, 3), [0.01, 0.01]);
  assert.deepEqual(splitQty(0, btc, 3), []);
});
