import test from 'node:test';
import assert from 'node:assert';

import { searchTermsFromOpenFoodFacts, findProductByBarcode, addProductByBarcode } from '../lib/barcode';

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
  assert.deepStrictEqual(searchTermsFromOpenFoodFacts(body, BARCODE), ["Cola", "Coca-Cola"]);
});

test('without a Dutch name the general name is used, then the brand', () => {
  const body = off({ product_name: "Coca-Cola Original", brands: "COCA-COLA SERVICES SA/NV" });
  assert.deepStrictEqual(searchTermsFromOpenFoodFacts(body, BARCODE), ["Coca-Cola Original", "COCA-COLA SERVICES SA/NV"]);
});

test('a brand that is also the name is not searched for twice', () => {
  assert.deepStrictEqual(searchTermsFromOpenFoodFacts(off({ brands: "Unox" }), BARCODE), ["Unox"]);
});

test('an unknown product, or an unreadable answer, searches Picnic for the barcode itself', () => {
  assert.deepStrictEqual(searchTermsFromOpenFoodFacts(off(null), BARCODE), [BARCODE]);
  assert.deepStrictEqual(searchTermsFromOpenFoodFacts("<html>", BARCODE), [BARCODE]);
});

test('a known product without any name gives nothing to search for', () => {
  assert.deepStrictEqual(searchTermsFromOpenFoodFacts(off({ quantity: "1,5 l" }), BARCODE), []);
});

test('the brand is tried when the name finds nothing in Picnic', async () => {
  const { utils, searched } = fakeUtils({ "Coca-Cola": "s100" });
  const body = off({ product_name: "Coca-Cola Original", brands: "Coca-Cola" });
  const productId = await findProductByBarcode(utils, BARCODE, async () => body);
  assert.strictEqual(productId, "s100");
  assert.deepStrictEqual(searched, ["Coca-Cola Original", "Coca-Cola"]);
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

test('nothing found anywhere is a failure, and nothing goes in the cart', async () => {
  const { utils, added } = fakeUtils({});
  const result = await addProductByBarcode(utils, BARCODE, async () => off(null));
  assert.deepStrictEqual(result, { success: false, error: 'Product not found in barcode database or Picnic' });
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
