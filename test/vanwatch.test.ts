import test from 'node:test';
import assert from 'node:assert';

import { arrivalOf, dueIn, planWatch, WATCH_INTERVAL, WATCH_INTERVAL_CLOSE } from '../lib/vanwatch';

const MINUTE = 60 * 1000;
const START = "2026-07-28T16:00:00.000+02:00";
const END = "2026-07-28T16:20:00.000+02:00";
const from = (minutes: number) => Date.parse(START) + minutes * MINUTE;
const iso = (minutes: number) => new Date(from(minutes)).toISOString();

test('the arrival is only known once the van is on the road', () => {
  assert.strictEqual(arrivalOf(null), null);
  assert.strictEqual(arrivalOf({ inProgress: false, eta: START }), null);
  assert.strictEqual(arrivalOf({ inProgress: true, eta: END, etaStart: START }), END);
  assert.strictEqual(arrivalOf({ inProgress: true, eta: null, etaStart: START }), START);
  assert.strictEqual(arrivalOf({ inProgress: true, eta: null, etaStart: null }), null);
});

test('the watch opens three hours before the window and closes three hours after it', () => {
  assert.deepStrictEqual(planWatch(START, END, null, true, from(-181)), { opensIn: MINUTE });
  assert.deepStrictEqual(planWatch(START, END, null, true, from(-179)), { interval: WATCH_INTERVAL });
  assert.deepStrictEqual(planWatch(START, END, null, true, from(199)), { interval: WATCH_INTERVAL_CLOSE });
  assert.strictEqual(planWatch(START, END, null, true, from(201)), null);
  assert.strictEqual(planWatch(null, null, null, true, from(0)), null);
});

test('an early van is followed closely before the window, and only for a flow that counts down', () => {
  assert.deepStrictEqual(planWatch(START, END, iso(-21), true, from(-30)), { interval: WATCH_INTERVAL_CLOSE });
  assert.deepStrictEqual(planWatch(START, END, iso(-10), true, from(-30)), { interval: WATCH_INTERVAL });
  assert.deepStrictEqual(planWatch(START, END, iso(5), false, from(1)), { interval: WATCH_INTERVAL });
});

test('a head start is due the minutes before the arrival, at once when that has gone by, and not after the van has been', () => {
  assert.strictEqual(dueIn(START, 5, from(-8)), 3 * MINUTE);
  assert.strictEqual(dueIn(START, 5, from(-2)), 0);
  assert.strictEqual(dueIn(START, 5, from(2)), null);
});
