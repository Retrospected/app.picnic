import test from 'node:test';
import assert from 'node:assert';

import { getSecret, newSecret, secretMatches, rateLimiter, SECRET_SETTING } from '../lib/barcodesecret';

function store(initial: Record<string, any> = {}) {
  const values: Record<string, any> = { ...initial };
  return { values, get: (key: string) => values[key], set: (key: string, value: any) => { values[key] = value; } };
}

test('the secret is made the first time it is asked for, and kept', () => {
  const settings = store();
  const secret = getSecret(settings);
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.strictEqual(settings.values[SECRET_SETTING], secret);
  assert.strictEqual(getSecret(settings), secret);
});

test('a new secret ends the old one', () => {
  const settings = store();
  const old = getSecret(settings);
  const fresh = newSecret(settings);
  assert.notStrictEqual(fresh, old);
  assert.strictEqual(secretMatches(settings, fresh), true);
  assert.strictEqual(secretMatches(settings, old), false);
});

test('only the secret itself is accepted', () => {
  const settings = store();
  const secret = getSecret(settings);
  assert.strictEqual(secretMatches(settings, secret), true);
  for (const given of [undefined, null, "", secret.slice(1), secret + "x", secret.toUpperCase(), 42, { secret }, [secret]]) {
    assert.strictEqual(secretMatches(settings, given), false, JSON.stringify(given));
  }
});

test('with no secret made yet nothing is accepted, not even nothing', () => {
  assert.strictEqual(secretMatches(store(), ""), false);
  assert.strictEqual(secretMatches(store(), undefined), false);
  assert.strictEqual(secretMatches(store({ [SECRET_SETTING]: [] }), "[]"), false);
});

test('the rate limit lets a burst through, then waits for the window to pass', () => {
  let now = 1000;
  const allowed = rateLimiter(3, 5000, () => now);
  assert.deepStrictEqual([allowed(), allowed(), allowed(), allowed()], [true, true, true, false]);
  now += 4999;
  assert.strictEqual(allowed(), false);
  now += 1;
  assert.strictEqual(allowed(), true);
});

test('a clock set back does not lock the route', () => {
  let now = 100000;
  const allowed = rateLimiter(2, 5000, () => now);
  allowed(); allowed();
  now = 0;
  assert.strictEqual(allowed(), true);
});
