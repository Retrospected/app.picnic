import test, { mock } from 'node:test';
import assert from 'node:assert';
import https from 'https';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';

import Module from 'module';

// api.ts and lib/actions.ts lead to 'homey', which only exists inside Homey:
// point it at the stand-in the other tests use, before requiring them
type Resolver = (this: unknown, request: string, ...rest: unknown[]) => string;
const loader = Module as unknown as { _resolveFilename: Resolver };
const resolveFilename = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) {
  if (request === 'homey') return path.join(__dirname, 'support', 'homey.ts');
  return resolveFilename.call(this, request, ...rest);
};

const api: typeof import('../api') = require('../api');
const Actions: typeof import('../lib/actions').default = require('../lib/actions').default;

// Open Food Facts answering with a product, or with v2's 404 for an unknown
// one, without going out on the network.
function fakeOpenFoodFacts(product: object | null) {
  const asked: string[] = [];
  mock.method(https, 'request', (options: any, onResponse: (res: any) => void) => {
    asked.push(options.hostname + options.path);
    const req: any = new EventEmitter();
    req.end = () => {
      const res: any = new EventEmitter();
      res.statusCode = product === null ? 404 : 200;
      res.setEncoding = () => {};
      onResponse(res);
      res.emit('data', JSON.stringify(product === null ? { status: 0, status_verbose: "product not found" } : { status: 1, product }));
      res.emit('end');
    };
    req.destroy = () => {};
    return req;
  });
  return asked;
}

function fakeHomey(found: Record<string, string>) {
  // what happened, in order: products added and cards fired
  const events: string[] = [];
  const fired: { barcode: string, success: boolean, product: string }[] = [];
  const added: string[] = [];
  const logged: string[] = [];
  const listeners: Record<string, (args: any) => Promise<any>> = {};
  const stored: Record<string, any> = {};
  const card = (id: string) => ({
    registerRunListener(fn: any) { listeners[id] = fn; return this; },
    registerArgumentAutocompleteListener() { return this; },
    getArgument() { return { registerAutocompleteListener() {} }; }
  });
  const settings = {
    get: (key: string) => key in stored ? stored[key] : [],
    set: (key: string, value: any) => { stored[key] = value; }
  };
  // the one account there is, whose settings are the app's own
  const account: any = {
    id: "default",
    name: "Picnic",
    settings,
    utils: {
      settings,
      homey: { app: { debug(message: string) { logged.push(message); } } },
      searchItem(term: string, cb: (r: string | Error) => void) {
        cb(found[term] !== undefined ? found[term] : new Error("Couldn't find item"));
      },
      addItemToCart(productId: string, cb: (r: string | Error) => void) {
        events.push('added');
        added.push(productId);
        cb("Coca-Cola 1,5 L");
      }
    }
  };
  const homey: any = {
    settings,
    __: (key: string) => key,
    flow: { getActionCard: card },
    app: {
      debug(message: string) { logged.push(message); },
      async triggerBarcodeWebhook(about: any, barcode: string, success: boolean, product: string) {
        assert.strictEqual(about, account);
        events.push('fired');
        fired.push({ barcode, success, product });
        return true;
      },
      account: (id?: string) => (!id || id === account.id ? account : null),
      accountList: () => [account],
      accountFor: (argument: any) => {
        if (!argument || !argument.id || argument.id === account.id) return account;
        throw new Error("errors.account-gone");
      },
      accountChoices: () => [{ id: account.id, name: account.name }]
    }
  };
  return { homey, events, fired, added, logged, listeners, stored };
}

// The webhook's rate limit lives as long as the module: each test gets a clock
// a minute after the last one's, so they do not count against each other.
let clock = 0;
test.beforeEach(() => {
  clock += 60000;
  mock.timers.enable({ apis: ['Date'], now: clock });
});
test.afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

async function secretOf(homey: any): Promise<string> {
  return (await api.getBarcodeSecret({ homey, body: {}, query: {} })).secret;
}

test('the settings page adds the product for a barcode', async () => {
  const asked = fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added, fired } = fakeHomey({ "Coca-Cola Original": "s100" });
  const result = await api.addProductByBarcode({ homey, body: { barcode: " 5449000000996 " }, query: {} });
  assert.deepStrictEqual(result, { success: true, productName: "Coca-Cola 1,5 L", message: "✓ Added to your Picnic cart: Coca-Cola 1,5 L" });
  assert.deepStrictEqual(added, ["s100"]);
  assert.deepStrictEqual(fired, [], 'only a phone fires the card');
  assert.deepStrictEqual(asked, ["world.openfoodfacts.org/api/v2/product/5449000000996" +
    "?fields=product_name,product_name_nl,generic_name,generic_name_nl,status"]);
});

test('only a barcode sent as text is taken: a number has lost its leading zeros', async () => {
  const asked = fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added } = fakeHomey({ "Coca-Cola Original": "s100" });
  for (const barcode of [12345678905, { toString: () => "5449000000996" }, ["5449000000996"]]) {
    const result = await api.addProductByBarcode({ homey, body: { barcode }, query: {} });
    assert.deepStrictEqual(result, { success: false, error: 'No barcode provided', message: '✗ Not added: no barcode was sent' }, JSON.stringify(barcode));
  }
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(added, []);
});

test('the settings page refuses what is not a barcode before asking anyone', async () => {
  const asked = fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey } = fakeHomey({});
  const result = await api.addProductByBarcode({ homey, body: { barcode: "12ab" }, query: {} });
  assert.deepStrictEqual(result, { success: false, error: 'A barcode is 8 to 14 digits', message: '✗ Not added: a barcode is 8 to 14 digits' });
  assert.deepStrictEqual(asked, []);
});

test('the secret is made once, and a new one ends the old one', async () => {
  const { homey, stored } = fakeHomey({});
  const first = await secretOf(homey);
  assert.strictEqual(await secretOf(homey), first);
  const fresh = (await api.newBarcodeSecret({ homey, body: {}, query: {} })).secret;
  assert.notStrictEqual(fresh, first);
  assert.strictEqual(stored.barcodeWebhookSecret, fresh);
});

test('the webhook adds the product, then fires the card saying so, with the barcode in the body or the query', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, events, fired, added } = fakeHomey({ "Coca-Cola Original": "s100" });
  const secret = await secretOf(homey);

  const fromBody = await api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret }, query: {} });
  const fromQuery = await api.barcodeWebhook({ homey, body: { secret }, query: { barcode: "5449000000996" } });

  assert.deepStrictEqual(fromBody, { success: true, productName: "Coca-Cola 1,5 L", message: "✓ Added to your Picnic cart: Coca-Cola 1,5 L", barcode: "5449000000996" });
  assert.deepStrictEqual(fromQuery, fromBody);
  assert.deepStrictEqual(events, ['added', 'fired', 'added', 'fired']);
  assert.deepStrictEqual(fired[0], { barcode: "5449000000996", success: true, product: "Coca-Cola 1,5 L" });
  assert.deepStrictEqual(added, ["s100", "s100"]);
});

test('a barcode whose product is not added still fires the card, saying it did not work', async () => {
  fakeOpenFoodFacts(null);
  const { homey, fired, added } = fakeHomey({});
  const secret = await secretOf(homey);
  const result = await api.barcodeWebhook({ homey, body: { barcode: "8710398999999", secret }, query: {} });
  assert.deepStrictEqual(result, {
    success: false, error: 'Barcode not found in Open Food Facts',
    message: '✗ Not added: Open Food Facts does not know this barcode. You can add the product there, in its app'
  });
  assert.deepStrictEqual(fired, [{ barcode: "8710398999999", success: false, product: "" }]);
  assert.deepStrictEqual(added, []);
});

test('the webhook refuses what is not a barcode, and fires nothing for it', async () => {
  const asked = fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, fired } = fakeHomey({});
  const secret = await secretOf(homey);
  const result = await api.barcodeWebhook({ homey, body: { barcode: "drop table", secret }, query: {} });
  assert.deepStrictEqual(result, { success: false, error: 'A barcode is 8 to 14 digits', message: '✗ Not added: a barcode is 8 to 14 digits' });
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(fired, []);
});

test('the webhook without the right secret is refused, and nothing is added, fired or logged of it', async () => {
  const asked = fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, fired, added, logged } = fakeHomey({ "Coca-Cola Original": "s100" });
  const secret = await secretOf(homey);
  const wrong = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');

  for (const request of [
    { body: { barcode: "5449000000996" }, query: {} },
    { body: { barcode: "5449000000996", secret: wrong }, query: {} },
    { body: { barcode: "5449000000996", secret: { secret } }, query: {} },
    { body: undefined, query: { barcode: "5449000000996", secret: wrong } },
    // the right secret, but in the URL, where logs keep it
    { body: undefined, query: { barcode: "5449000000996", secret } },
  ]) {
    await assert.rejects(api.barcodeWebhook({ homey, ...request } as any),
      (err: any) => err.statusCode === 401 && /secret is wrong/.test(err.message));
  }
  assert.deepStrictEqual(asked, []);
  assert.deepStrictEqual(fired, []);
  assert.deepStrictEqual(added, []);
  assert.ok(!logged.some(line => line.includes(secret.slice(0, 8)) || line.includes(wrong.slice(0, 8))));
});

test('a webhook with no secret made yet refuses everyone', async () => {
  const { homey } = fakeHomey({});
  await assert.rejects(api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret: "" }, query: {} }), (err: any) => err.statusCode === 401);
});

test('the secret is not written to the log when the product is added', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, logged } = fakeHomey({ "Coca-Cola Original": "s100" });
  const secret = await secretOf(homey);
  await api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret }, query: {} });
  assert.ok(logged.length > 0);
  assert.ok(!logged.some(line => line.includes(secret)));
});

test('the webhook answers 10 requests per 5 seconds, then refuses until the window has passed', async () => {
  const { homey } = fakeHomey({});
  const secret = await secretOf(homey);
  const request = { homey, body: { secret }, query: {} };
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(((await api.barcodeWebhook(request)) as any).success, false);
  }
  await assert.rejects(api.barcodeWebhook(request),
    (err: any) => err.statusCode === 429 && /too many scans/.test(err.message));
  mock.timers.tick(5000);
  assert.strictEqual(((await api.barcodeWebhook(request)) as any).success, false);
});

test('requests without the secret do not use up what the phone is allowed', async () => {
  const { homey } = fakeHomey({});
  const secret = await secretOf(homey);
  for (let i = 0; i < 50; i++) {
    await assert.rejects(api.barcodeWebhook({ homey, body: { secret: "wrong" }, query: {} }),
      (err: any) => err.statusCode === 401);
  }
  const result: any = await api.barcodeWebhook({ homey, body: { secret }, query: {} });
  assert.strictEqual(result.success, false);
  assert.match(result.error, /No barcode provided/);
});

test('a flow card that cannot be fired does not change what the phone is told', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added } = fakeHomey({ "Coca-Cola Original": "s100" });
  homey.app.triggerBarcodeWebhook = async () => { throw new Error("card not registered"); };
  const secret = await secretOf(homey);
  const result: any = await api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret }, query: {} });
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(added, ["s100"]);
});

test('the webhook without a barcode says how to send one and fires nothing', async () => {
  const { homey, fired } = fakeHomey({});
  const secret = await secretOf(homey);
  const result: any = await api.barcodeWebhook({ homey, body: { secret }, query: {} });
  assert.strictEqual(result.success, false);
  assert.match(result.error, /"barcode"/);
  assert.deepStrictEqual(fired, []);
});

test('the flow card adds the product, and fails with the reason when it cannot', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added, listeners } = fakeHomey({ "Coca-Cola Original": "s100" });
  await new Actions({ homey }).onInit();

  assert.strictEqual(typeof listeners['add_product_barcode'], 'function');
  assert.strictEqual(await listeners['add_product_barcode']({ barcode: "5449000000996" }), true);
  assert.deepStrictEqual(added, ["s100"]);

  mock.restoreAll();
  fakeOpenFoodFacts(null);
  await assert.rejects(listeners['add_product_barcode']({ barcode: "0000000000000" }), /Barcode not found in Open Food Facts/);
  await assert.rejects(listeners['add_product_barcode']({ barcode: "abc" }), /8 to 14 digits/);
});

test('app.json declares the card, the trigger and the API routes, and app.ts registers the trigger', () => {
  const root = path.join(__dirname, '..');
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.ok(app.flow.actions.some((c: any) => c.id === 'add_product_barcode'));
  assert.deepStrictEqual(app.api.addProductByBarcode, { method: 'POST', path: '/addProductByBarcode' });
  assert.deepStrictEqual(app.api.barcodeWebhook, { method: 'POST', path: '/barcode', public: true });
  assert.deepStrictEqual(app.api.getBarcodeSecret, { method: 'GET', path: '/barcodeSecret' });
  assert.deepStrictEqual(app.api.newBarcodeSecret, { method: 'POST', path: '/barcodeSecret' });
  // only the phone's route is public: the settings page's routes need a login
  const publicRoutes = Object.keys(app.api).filter(name => app.api[name].public);
  assert.deepStrictEqual(publicRoutes, ['barcodeWebhook']);

  const trigger = app.flow.triggers.find((c: any) => c.id === 'barcode_webhook');
  assert.deepStrictEqual(trigger.tokens.map((t: any) => [t.name, t.type]),
    [['barcode', 'string'], ['success', 'boolean'], ['product', 'string'], ['account', 'string']]);

  // app.json is generated from .homeycompose, and the two must say the same
  const compose = JSON.parse(fs.readFileSync(path.join(root, '.homeycompose', 'app.json'), 'utf8'));
  for (const name of ['addProductByBarcode', 'getBarcodeSecret', 'newBarcodeSecret', 'barcodeWebhook']) {
    assert.deepStrictEqual(app.api[name], compose.api[name], name);
  }
  const composeTrigger = JSON.parse(fs.readFileSync(path.join(root, '.homeycompose', 'flow', 'triggers', 'barcode_webhook.json'), 'utf8'));
  assert.deepStrictEqual(trigger, composeTrigger);
  const action = app.flow.actions.find((c: any) => c.id === 'add_product_barcode');
  const composeAction = JSON.parse(fs.readFileSync(path.join(root, '.homeycompose', 'flow', 'actions', 'add_product_barcode.json'), 'utf8'));
  assert.deepStrictEqual(action, composeAction);

  // app.ts needs Homey to run, so only what it registers is checked
  const source = fs.readFileSync(path.join(root, 'app.ts'), 'utf8');
  assert.match(source, /const TRIGGERS = \[[^\]]*'barcode_webhook'/);
});

test('English and Dutch have the same barcode texts', () => {
  const root = path.join(__dirname, '..');
  const keysOf = (o: any, prefix = ''): string[] => Object.entries(o).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null ? keysOf(v, prefix + k + '.') : [prefix + k]);
  const [en, nl] = ['en', 'nl'].map(lang =>
    keysOf(JSON.parse(fs.readFileSync(path.join(root, 'locales', lang + '.json'), 'utf8')).settings.barcode).sort());
  assert.deepStrictEqual(nl, en);
});

test('every barcode text the settings page uses is in both languages', () => {
  const root = path.join(__dirname, '..');
  const page = fs.readFileSync(path.join(root, 'settings', 'index.html'), 'utf8');
  const keys = [...new Set([
    ...[...page.matchAll(/data-i18n="(settings\.barcode\.[\w.-]+)"/g)].map((m) => m[1]),
    ...[...page.matchAll(/Homey\.__\('(settings\.barcode\.[\w.-]+)'\)/g)].map((m) => m[1]),
  ])];
  assert.ok(keys.length >= 10, 'found ' + keys.length + ' keys');
  for (const lang of ['en', 'nl']) {
    const texts = JSON.parse(fs.readFileSync(path.join(root, 'locales', lang + '.json'), 'utf8'));
    for (const key of keys) {
      const text = key.split('.').reduce((o: any, p) => o && o[p], texts);
      assert.ok(typeof text === 'string' && text.length > 0, lang + ' misses ' + key);
      // the page runs Angular, which would fill in {{…}} itself
      assert.ok(!text.includes('{{'), lang + ' ' + key + ' contains {{');
      // Homey puts these in the page as HTML, where <IP> would be an unknown
      // tag and simply vanish: placeholders like that belong in a <code>
      assert.ok(!/<[A-Za-z!\/]/.test(text), lang + ' ' + key + ' contains something that reads as a tag');
    }
  }
});

test('the message is in Dutch on a Homey set to Dutch, refusals included', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey } = fakeHomey({ "Coca-Cola Original": "s100" });
  homey.i18n = { getLanguage: () => 'nl' };
  const secret = await secretOf(homey);
  const result: any = await api.barcodeWebhook({ homey, body: { barcode: "5449000000996", secret }, query: {} });
  assert.strictEqual(result.message, "✓ In je Picnic-mandje: Coca-Cola 1,5 L");
  await assert.rejects(api.barcodeWebhook({ homey, body: { secret: "wrong" }, query: {} }),
    (err: any) => err.message === "✗ Niet toegevoegd: het geheim klopt niet. Kopieer het opnieuw uit de instellingen van de Picnic-app");
});

test('a webhook without a barcode answers a message too', async () => {
  const { homey } = fakeHomey({});
  const secret = await secretOf(homey);
  const result: any = await api.barcodeWebhook({ homey, body: { secret }, query: {} });
  assert.strictEqual(result.message, "✗ Not added: no barcode was sent");
});
