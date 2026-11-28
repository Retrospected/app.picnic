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

// Open Food Facts answering with a product, without going out on the network.
function fakeOpenFoodFacts(product: object | null) {
  const asked: string[] = [];
  mock.method(https, 'request', (options: any, onResponse: (res: any) => void) => {
    asked.push(options.hostname + options.path);
    const req: any = new EventEmitter();
    req.end = () => {
      const res: any = new EventEmitter();
      res.setEncoding = () => {};
      onResponse(res);
      res.emit('data', JSON.stringify(product === null ? { status: 0 } : { status: 1, product }));
      res.emit('end');
    };
    req.destroy = () => {};
    return req;
  });
  return asked;
}

function fakeHomey(found: Record<string, string>) {
  const fired: string[] = [];
  const added: string[] = [];
  const listeners: Record<string, (args: any) => Promise<any>> = {};
  const card = (id: string) => ({
    registerRunListener(fn: any) { listeners[id] = fn; return this; },
    getArgument() { return { registerAutocompleteListener() {} }; }
  });
  const homey: any = {
    settings: { get: () => [] },
    flow: { getActionCard: card },
    app: {
      debug() {},
      async triggerBarcodeWebhook(barcode: string) { fired.push(barcode); return true; },
      utils: {
        homey: { app: { debug() {} } },
        searchItem(term: string, cb: (r: string | Error) => void) {
          cb(found[term] !== undefined ? found[term] : new Error("Couldn't find item"));
        },
        addItemToCart(productId: string, cb: (r: string | Error) => void) {
          added.push(productId);
          cb("Coca-Cola 1,5 L");
        }
      }
    }
  };
  return { homey, fired, added, listeners };
}

test.afterEach(() => mock.restoreAll());

test('the settings page adds the product for a barcode', async () => {
  const asked = fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added } = fakeHomey({ "Coca-Cola Original": "s100" });
  const result = await api.addProductByBarcode({ homey, body: { barcode: " 5449000000996 " }, query: {} });
  assert.deepStrictEqual(result, { success: true, productName: "Coca-Cola 1,5 L" });
  assert.deepStrictEqual(added, ["s100"]);
  assert.deepStrictEqual(asked, ["world.openfoodfacts.org/api/v0/product/5449000000996.json"]);
});

test('the webhook fires the flow card and adds the product, from the body or the query', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, fired, added } = fakeHomey({ "Coca-Cola Original": "s100" });

  const fromBody = await api.barcodeWebhook({ homey, body: { barcode: "5449000000996" }, query: {} });
  const fromQuery = await api.barcodeWebhook({ homey, body: undefined, query: { barcode: "5449000000996" } });

  assert.deepStrictEqual(fromBody, { success: true, productName: "Coca-Cola 1,5 L", barcode: "5449000000996" });
  assert.deepStrictEqual(fromQuery, fromBody);
  assert.deepStrictEqual(fired, ["5449000000996", "5449000000996"]);
  assert.deepStrictEqual(added, ["s100", "s100"]);
});

test('a flow card that cannot be fired does not keep the product out of the cart', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added } = fakeHomey({ "Coca-Cola Original": "s100" });
  homey.app.triggerBarcodeWebhook = async () => { throw new Error("card not registered"); };
  const result: any = await api.barcodeWebhook({ homey, body: { barcode: "5449000000996" }, query: {} });
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(added, ["s100"]);
});

test('the webhook without a barcode says how to send one and fires nothing', async () => {
  const { homey, fired } = fakeHomey({});
  const result: any = await api.barcodeWebhook({ homey, body: {}, query: {} });
  assert.strictEqual(result.success, false);
  assert.match(result.error, /\?barcode=/);
  assert.deepStrictEqual(fired, []);
});

test('the flow card adds the product and answers true, or false when it is not found', async () => {
  fakeOpenFoodFacts({ product_name: "Coca-Cola Original" });
  const { homey, added, listeners } = fakeHomey({ "Coca-Cola Original": "s100" });
  await new Actions({ homey }).onInit();

  assert.strictEqual(typeof listeners['add_product_barcode'], 'function');
  assert.strictEqual(await listeners['add_product_barcode']({ barcode: "5449000000996" }), true);
  assert.deepStrictEqual(added, ["s100"]);

  mock.restoreAll();
  fakeOpenFoodFacts(null);
  assert.strictEqual(await listeners['add_product_barcode']({ barcode: "0000000000000" }), false);
});

test('app.json declares the card, the trigger and both API routes, and app.ts registers the trigger', () => {
  const root = path.join(__dirname, '..');
  const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));
  assert.ok(app.flow.actions.some((c: any) => c.id === 'add_product_barcode'));
  assert.ok(app.flow.triggers.some((c: any) => c.id === 'barcode_webhook'));
  assert.deepStrictEqual(app.api.addProductByBarcode, { method: 'POST', path: '/addProductByBarcode' });
  assert.deepStrictEqual(app.api.barcodeWebhook, { method: 'POST', path: '/barcode' });

  const source = fs.readFileSync(path.join(root, 'app.ts'), 'utf8');
  assert.match(source, /this\._barcodeWebhookTrigger = this\._triggerCard\('barcode_webhook'\)/);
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
    }
  }
});
