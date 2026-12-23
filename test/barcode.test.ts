import test from 'node:test';
import assert from 'node:assert';

import { productNameFromOpenFoodFacts, findProductByBarcode, addProductByBarcode } from '../lib/barcode';
import { NOT_LOGGED_IN } from '../lib/refusal';

const BARCODE = "5449000000996";

function off(product: object | null, status = 1) {
  return JSON.stringify(product === null ? { status: 0, status_verbose: "product not found" } : { status, product });
}

// Open Food Facts answering with a body and an HTTP status. An unknown
// product is a 404 in v2 of its API.
function answers(body: string, statusCode = 200) {
  return async () => ({ statusCode, body });
}

// A Utils as the barcode code uses it: search answers per term, the cart
// answers with a name or an error. What was searched for is recorded.
function fakeUtils(found: Record<string, string>, cart: string | Error = "Coca-Cola 1,5 L", country = "nl") {
  const searched: string[] = [];
  const added: string[] = [];
  const utils: any = {
    settings: { get: (key: string) => key === "country" ? country : undefined },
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
  const productId = await findProductByBarcode(utils, BARCODE, answers(body));
  assert.ok(productId instanceof Error);
  assert.strictEqual(productId.message, 'Product "Coca-Cola Original" not found in Picnic');
  assert.deepStrictEqual(searched, ["Coca-Cola Original"]);
});

test('a barcode Open Food Facts does not know is a failure, without searching Picnic', async () => {
  const { utils, searched } = fakeUtils({ [BARCODE]: "s200" });
  const productId = await findProductByBarcode(utils, BARCODE, answers(off(null), 404));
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
  const result = await addProductByBarcode(utils, BARCODE, answers(off({ product_name: "Coca-Cola Original" })));
  assert.deepStrictEqual(result, { success: true, productName: "Coca-Cola 1,5 L" });
  assert.deepStrictEqual(added, ["s100"]);
});

test('a cart that refuses the product is answered as a failure', async () => {
  const { utils } = fakeUtils({ "Coca-Cola Original": "s100" }, new Error("Couldn't add item"));
  const result = await addProductByBarcode(utils, BARCODE, answers(off({ product_name: "Coca-Cola Original" })));
  assert.deepStrictEqual(result, { success: false, error: "Couldn't add item" });
});

test('a name Picnic does not know is a failure, and nothing goes in the cart', async () => {
  const { utils, added } = fakeUtils({});
  const result = await addProductByBarcode(utils, BARCODE, answers(off({ product_name: 'Onbekend' })));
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

test('anything but 8 to 14 digits is refused before Open Food Facts is asked', async () => {
  for (const barcode of ["abc", "1234567", "123456789012345", "5449 0000 0099", "5449000000996; rm", "[object Object]"]) {
    const { utils, searched } = fakeUtils({});
    let asked = false;
    const result = await addProductByBarcode(utils, barcode, async () => { asked = true; return null; });
    assert.deepStrictEqual(result, { success: false, error: 'A barcode is 8 to 14 digits' }, barcode);
    assert.strictEqual(asked, false, barcode);
    assert.deepStrictEqual(searched, [], barcode);
  }
});

test('EAN-8 and GTIN-14 are barcodes too', async () => {
  for (const barcode of ["96385074", "15449000000993"]) {
    const { utils, added } = fakeUtils({ "Cola": "s100" });
    const result = await addProductByBarcode(utils, barcode, answers(off({ product_name: "Cola" })));
    assert.strictEqual(result.success, true, barcode);
    assert.deepStrictEqual(added, ["s100"]);
  }
});

test('a 404 that says the product is unknown is "not found", not an error', async () => {
  const { utils } = fakeUtils({});
  const body = JSON.stringify({ code: BARCODE, status: 0, status_verbose: "product not found" });
  const productId = await findProductByBarcode(utils, BARCODE, answers(body, 404));
  assert.ok(productId instanceof Error);
  assert.strictEqual(productId.message, 'Barcode not found in Open Food Facts');
});

test('Open Food Facts answering with an error status is a lookup error, without searching Picnic', async () => {
  for (const statusCode of [500, 503, 429, 404]) {
    const { utils, searched } = fakeUtils({ "Coca-Cola Original": "s100" });
    // a found product in the body does not make an error status an answer,
    // and a 404 that is not Open Food Facts' own "not found" is no answer either
    const body = statusCode === 404 ? "<html>Not Found</html>" : off({ product_name: "Coca-Cola Original" });
    const productId = await findProductByBarcode(utils, BARCODE, answers(body, statusCode));
    assert.ok(productId instanceof Error, String(statusCode));
    assert.strictEqual(productId.message, 'Error looking up barcode', String(statusCode));
    assert.deepStrictEqual(searched, [], String(statusCode));
  }
});

test('the name is taken in the language of the Picnic store', () => {
  const body = off({ product_name_nl: "Cola", product_name_de: "Cola Getränk", product_name: "Coca-Cola Original" });
  assert.strictEqual(productNameFromOpenFoodFacts(body, 'nl'), "Cola");
  assert.strictEqual(productNameFromOpenFoodFacts(body, 'de'), "Cola Getränk");
  assert.strictEqual(productNameFromOpenFoodFacts(off({ product_name_nl: "Cola", product_name: "Coca-Cola" }), 'de'), "Coca-Cola");
});

test('a German store asks Open Food Facts for German names and searches with one', async () => {
  const { utils, searched } = fakeUtils({ "Cola Getränk": "s100" }, "Coca-Cola 1,5 L", "de");
  const languages: string[] = [];
  const body = off({ product_name_nl: "Cola", product_name_de: "Cola Getränk" });
  const result = await addProductByBarcode(utils, BARCODE, async (_barcode, language) => { languages.push(language); return { statusCode: 200, body }; });
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(languages, ["de"]);
  assert.deepStrictEqual(searched, ["Cola Getränk"]);
});

test('a search that throws instead of answering is a failure, not a hang', async () => {
  const { utils } = fakeUtils({});
  utils.searchItem = async () => { throw new TypeError('Invalid value "undefined" for header "x-picnic-auth"'); };
  const result = await addProductByBarcode(utils, BARCODE, answers(off({ product_name: "Cola" })));
  assert.deepStrictEqual(result, { success: false, error: 'Product "Cola" not found in Picnic' });
});

test('an add that throws instead of answering is a failure, not a hang', async () => {
  const { utils } = fakeUtils({ "Cola": "s100" });
  utils.addItemToCart = () => { throw new Error("boom"); };
  const result = await addProductByBarcode(utils, BARCODE, answers(off({ product_name: "Cola" })));
  assert.deepStrictEqual(result, { success: false, error: "boom" });
});

test('not being logged in to Picnic is said as such', async () => {
  const { utils } = fakeUtils({});
  utils.searchItem = (_term: string, callback: (r: string | Error) => void) => callback(new Error(NOT_LOGGED_IN));
  const result = await addProductByBarcode(utils, BARCODE, answers(off({ product_name: "Cola" })));
  assert.deepStrictEqual(result, { success: false, error: 'Not logged in to Picnic' });
});
