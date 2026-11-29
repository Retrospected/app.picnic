import test, { mock } from 'node:test';
import assert from 'node:assert';
import https from 'https';
import { EventEmitter } from 'events';
import path from 'path';

import Module from 'module';

// lib/utils.ts leads to 'homey', which only exists inside Homey: point it at
// the stand-in the other tests use, before requiring it
type Resolver = (this: unknown, request: string, ...rest: unknown[]) => string;
const loader = Module as unknown as { _resolveFilename: Resolver };
const resolveFilename = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) {
  if (request === 'homey') return path.join(__dirname, 'support', 'homey.ts');
  return resolveFilename.call(this, request, ...rest);
};

const Utils: typeof import('../lib/utils').default = require('../lib/utils').default;
const { NOT_LOGGED_IN }: typeof import('../lib/refusal') = require('../lib/refusal');

function utilsWith(settings: Record<string, any>) {
  const homey: any = {
    settings: { get: (key: string) => settings[key], set: (key: string, value: any) => { settings[key] = value; } },
    app: { debug() {} }
  };
  return new Utils({ homey });
}

// A request that never answers: what is done with it is recorded.
function silentPicnic() {
  const requests: any[] = [];
  mock.method(https, 'request', () => {
    const req: any = new EventEmitter();
    req.write = () => {};
    req.end = () => {};
    req.destroy = (error: Error) => { req.destroyed = true; req.emit('error', error); };
    requests.push(req);
    return req;
  });
  return requests;
}

function answer<T>(start: (callback: (result: T) => void) => unknown): Promise<T> {
  return new Promise((resolve) => { start(resolve); });
}

test.afterEach(() => mock.restoreAll());

test('without a session a search answers "not logged in" without asking Picnic', async () => {
  const requests = silentPicnic();
  const utils = utilsWith({ url: "storefront-prod.nl.picnicinternational.com" });
  const result = await answer<string | Error>((cb) => utils.searchItem("cola", cb));
  assert.ok(result instanceof Error);
  assert.strictEqual(result.message, NOT_LOGGED_IN);
  assert.strictEqual(requests.length, 0);
});

test('without a session an add answers "not logged in" without taking the lock', async () => {
  const requests = silentPicnic();
  const settings: Record<string, any> = { url: "storefront-prod.nl.picnicinternational.com" };
  const utils = utilsWith(settings);
  const result = await answer<string | Error>((cb) => utils.addItemToCart("s100", cb));
  assert.ok(result instanceof Error);
  assert.strictEqual(result.message, NOT_LOGGED_IN);
  assert.strictEqual(requests.length, 0);
  assert.ok(!settings.additemLock);
});

test('a search Picnic does not answer is given up on at the timeout', async () => {
  const requests = silentPicnic();
  const utils = utilsWith({ url: "x", "x-picnic-auth": "token" });
  const result = answer<string | Error>((cb) => utils.searchItem("cola", cb));
  await new Promise(setImmediate);
  requests[0].emit('timeout');
  const outcome = await result;
  assert.ok(outcome instanceof Error);
  assert.strictEqual(requests[0].destroyed, true);
});

test('an add Picnic does not answer is given up on at the timeout, and the lock released', async () => {
  const requests = silentPicnic();
  const settings: Record<string, any> = { url: "x", "x-picnic-auth": "token" };
  const utils = utilsWith(settings);
  const result = answer<string | Error>((cb) => utils.addItemToCart("s100", cb));
  // addItemToCart first waits for the lock, which is free
  while (requests.length === 0) await new Promise(setImmediate);
  assert.strictEqual(settings.additemLock, true);
  requests[0].emit('timeout');
  const outcome = await result;
  assert.ok(outcome instanceof Error);
  assert.strictEqual(outcome.message, "Couldn't add item");
  assert.strictEqual(settings.additemLock, false);
});

test('a request that cannot even be made is answered, and the lock released', async () => {
  mock.method(https, 'request', () => { throw new TypeError('Invalid value for header'); });
  const settings: Record<string, any> = { url: "x", "x-picnic-auth": "token" };
  const utils = utilsWith(settings);

  const search = await answer<string | Error>((cb) => utils.searchItem("cola", cb));
  assert.ok(search instanceof Error);

  const add = await answer<string | Error>((cb) => utils.addItemToCart("s100", cb));
  assert.ok(add instanceof Error);
  assert.strictEqual(settings.additemLock, false);
});
