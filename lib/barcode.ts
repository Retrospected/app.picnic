import https from 'https'
import type Utils from './utils'

// Adding a product by its barcode (EAN). Picnic's search does not know
// barcodes, so the barcode is looked up in Open Food Facts first and the
// product name found there is what Picnic is searched for.

// What to search Picnic for, in order, given Open Food Facts' answer.
//
// - product found: its name (Dutch first), and then its brand if that differs
// - product unknown, or the answer unreadable: the barcode itself, which
//   Picnic sometimes still matches
// - product found without anything to search for: nothing
export function searchTermsFromOpenFoodFacts(body: string, barcode: string): string[] {
  var data: any;
  try {
    data = JSON.parse(body);
  } catch (exception) {
    return [barcode];
  }

  if (!data || data.status !== 1 || !data.product) {
    return [barcode];
  }

  const product = data.product;
  const name = product.product_name_nl ||
               product.product_name ||
               product.generic_name_nl ||
               product.generic_name ||
               product.brands;

  if (!name) {
    return [];
  }

  const terms = [name];
  if (product.brands && product.brands !== name) {
    terms.push(product.brands);
  }
  return terms;
}

// Open Food Facts' answer for a barcode, or null when it could not be asked.
export function fetchOpenFoodFacts(barcode: string): Promise<string | null> {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'world.openfoodfacts.org',
      port: 443,
      path: '/api/v0/product/' + encodeURIComponent(barcode) + '.json',
      method: 'GET',
      timeout: 10000,
      headers: { "User-Agent": "Homey-Picnic-App/1.0" }
    }, (res) => {
      var body = "";
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk });
      res.on('end', () => resolve(body));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => req.destroy(new Error("Open Food Facts did not answer in time")));
    req.end();
  });
}

function searchOnce(utils: Utils, term: string): Promise<string | Error> {
  return new Promise((resolve) => utils.searchItem(term, resolve));
}

function addOnce(utils: Utils, productId: string): Promise<string | Error> {
  return new Promise((resolve) => utils.addItemToCart(productId, resolve));
}

// The id of the Picnic product for a barcode, trying each search term in turn.
export async function findProductByBarcode(
  utils: Utils,
  barcode: string,
  lookup: (barcode: string) => Promise<string | null> = fetchOpenFoodFacts
): Promise<string | Error> {
  utils.homey.app.debug("Looking up barcode in Open Food Facts: " + barcode);

  const body = await lookup(barcode);
  if (body === null) {
    utils.homey.app.debug("ERROR looking up barcode " + barcode);
    return new Error('Error looking up barcode');
  }

  const terms = searchTermsFromOpenFoodFacts(body, barcode);
  if (terms.length === 0) {
    return new Error('No product name found for barcode');
  }

  for (const term of terms) {
    utils.homey.app.debug("Searching Picnic for '" + term + "' (barcode " + barcode + ")");
    const productId = await searchOnce(utils, term);
    if (!(productId instanceof Error)) {
      return productId;
    }
  }

  return new Error(terms[0] === barcode
    ? 'Product not found in barcode database or Picnic'
    : 'Product not found in Picnic');
}

// Looks the barcode up and puts the product in the cart. Answers with the name
// Picnic gave the product, or with why it did not work.
export async function addProductByBarcode(
  utils: Utils,
  barcode: string,
  lookup?: (barcode: string) => Promise<string | null>
): Promise<{ success: true, productName: string } | { success: false, error: string }> {
  if (!barcode) {
    return { success: false, error: 'No barcode provided' };
  }

  const productId = await findProductByBarcode(utils, barcode, lookup);
  if (productId instanceof Error) {
    return { success: false, error: productId.message };
  }

  const result = await addOnce(utils, productId);
  if (result instanceof Error) {
    return { success: false, error: result.message };
  }

  utils.homey.app.debug("Added product " + result + " for barcode " + barcode);
  return { success: true, productName: result };
}
