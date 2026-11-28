import test from 'node:test';
import assert from 'node:assert';

import { productNameFromOpenFoodFacts, findProductByBarcode, addProductByBarcode } from '../lib/barcode';

const BARCODE = "5449000000996";

function off(product: object | null, status = 1) {
  return JSON.stringify(product === null ? { status: 0 } : { status, product });
}

// A Utils as the barcode code uses it: search answers per term, the cart
// answers with a name or an error. What was searched for is recorded.
function fakeUtils(found: Record<string, string>, cart: string | Error = "Coca-Cola 1,5 L") {
  const searched: string[] = [];
  const added: string[] = [];
  const utils: any = {
    homey: { app: { debug() {} } },
    searchItem(term: string, callback: (r: string | Error) => void) {
      searched.push(term);
      callback(found[term] !== undefined ? found[term] : new Error("Couldn't find item"));
    },
    addItemToCart(productId: string, callback: (r: string | Error) => void) {
      added.push(productId);
      callback(cart);
    }
  };
  return { utils, searched, added };
}

test('a known product is searched for by its Dutch name first', () => {
  const body = off({ product_name_nl: "Cola", product_name: "Coca-Cola Original", brands: "Coca-Cola" });
  assert.strictEqual(productNameFromOpenFoodFacts(body), "Cola");
});

test('without a Dutch name the general name is used', () => {
  const body = off({ product_name: "Coca-Cola Original", brands: "COCA-COLA SERVICES SA/NV" });
  assert.strictEqual(productNameFromOpenFoodFacts(body), "Coca-Cola Original");
});

test('the brand alone is not a name: Picnic would pick any product of it', () => {
  assert.strictEqual(productNameFromOpenFoodFacts(off({ brands: "Unox" })), null);
});

test('an unknown product, or an unreadable answer, gives no name', () => {
  assert.strictEqual(productNameFromOpenFoodFacts(off(null)), null);
  assert.strictEqual(productNameFromOpenFoodFacts("<html>"), null);
});

test('only the name is searched for: no brand, no barcode, when it finds nothing', async () => {
  const { utils, searched } = fakeUtils({ "Coca-Cola": "s100", [BARCODE]: "s200" });
  const body = off({ product_name: "Coca-Cola Original", brands: "Coca-Cola" });
  const productId = await findProductByBarcode(utils, BARCODE, async () => body);
  assert.ok(productId instanceof Error);
  assert.strictEqual(productId.message, 'Product "Coca-Cola Original" not found in Picnic');
  assert.deepStrictEqual(searched, ["Coca-Cola Original"]);
});

test('a barcode Open Food Facts does not know is a failure, without searching Picnic', async () => {
  const { utils, searched } = fakeUtils({ [BARCODE]: "s200" });
  const productId = await findProductByBarcode(utils, BARCODE, async () => off(null));
  assert.ok(productId instanceof Error);
  assert.strictEqual(productId.message, 'Barcode not found in Open Food Facts');
  assert.deepStrictEqual(searched, []);
});

test('Open Food Facts not answering is an error, without searching Picnic', async () => {
  const { utils, searched } = fakeUtils({});
  const productId = await findProductByBarcode(utils, BARCODE, async () => null);
  assert.ok(productId instanceof Error);
  assert.deepStrictEqual(searched, []);
});

test('the product found is put in the cart and its name answered', async () => {
  const { utils, added } = fakeUtils({ "Coca-Cola Original": "s100" });
  const result = await addProductByBarcode(utils, BARCODE, async () => off({ product_name: "Coca-Cola Original" }));
  assert.deepStrictEqual(result, { success: true, productName: "Coca-Cola 1,5 L" });
  assert.deepStrictEqual(added, ["s100"]);
});

test('a cart that refuses the product is answered as a failure', async () => {
  const { utils } = fakeUtils({ "Coca-Cola Original": "s100" }, new Error("Couldn't add item"));
  const result = await addProductByBarcode(utils, BARCODE, async () => off({ product_name: "Coca-Cola Original" }));
  assert.deepStrictEqual(result, { success: false, error: "Couldn't add item" });
});

test('a name Picnic does not know is a failure, and nothing goes in the cart', async () => {
  const { utils, added } = fakeUtils({});
  const result = await addProductByBarcode(utils, BARCODE, async () => off({ product_name: 'Onbekend' }));
  assert.deepStrictEqual(result, { success: false, error: 'Product "Onbekend" not found in Picnic' });
  assert.deepStrictEqual(added, []);
});

test('an empty barcode is refused before anything is asked', async () => {
  const { utils, searched } = fakeUtils({});
  let asked = false;
  const result = await addProductByBarcode(utils, "", async () => { asked = true; return null; });
  assert.deepStrictEqual(result, { success: false, error: 'No barcode provided' });
  assert.strictEqual(asked, false);
  assert.deepStrictEqual(searched, []);
});
