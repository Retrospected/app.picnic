import crypto from 'crypto'

// The secret a phone sends along with a barcode. The /barcode route is public,
// so that a phone does not need a Homey API key, which would be able to
// control the whole home; this secret can do nothing but put groceries in the
// cart. Homey does not hand an API handler the request headers, so the secret
// travels in the body (or the query) rather than in an Authorization header.

export const SECRET_SETTING = 'barcodeWebhookSecret';

// What the app keeps its settings in, as far as the secret is concerned.
export interface SecretStore {
  get(key: string): any;
  set(key: string, value: any): void;
}

function generate(): string {
  return crypto.randomBytes(32).toString('base64url');
}

// The secret, made the first time it is asked for.
export function getSecret(settings: SecretStore): string {
  const secret = settings.get(SECRET_SETTING);
  if (typeof secret === 'string' && secret.length > 0) return secret;
  return newSecret(settings);
}

// A new secret, which ends the old one: a phone that still sends that is refused.
export function newSecret(settings: SecretStore): string {
  const secret = generate();
  settings.set(SECRET_SETTING, secret);
  return secret;
}

// Whether what came with a request is the secret. Compared in constant time,
// so how long a refusal takes says nothing about how much of it was right.
export function secretMatches(settings: SecretStore, given: unknown): boolean {
  const secret = settings.get(SECRET_SETTING);
  if (typeof secret !== 'string' || secret.length === 0) return false;
  if (typeof given !== 'string') return false;

  const expected = Buffer.from(secret, 'utf8');
  const actual = Buffer.from(given, 'utf8');
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

// At most `limit` requests within `windowMs`, kept in memory. The cloud
// address can be reached from anywhere, so this keeps anyone from hammering
// Open Food Facts and Picnic through the app.
export function rateLimiter(limit: number, windowMs: number, now: () => number = () => Date.now()) {
  let times: number[] = [];
  return function allowed(): boolean {
    const t = now();
    // a clock set back forgets what it had seen, rather than locking out
    times = times.filter(seen => seen <= t && t - seen < windowMs);
    if (times.length >= limit) return false;
    times.push(t);
    return true;
  };
}
