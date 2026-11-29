import https from 'https'
import type Utils from './utils'

// Adding a product by its barcode (EAN). Picnic's search does not know
// barcodes, so the barcode is looked up in Open Food Facts first and the
// product name found there is what Picnic is searched for.

// What Open Food Facts says about a barcode: unreadable (not an answer at all),
// unknown, or found, with the name of the product when it has one. Only a
// product name counts: the brand alone would let Picnic pick any product of
// that brand, which is very likely the wrong one.
function readOpenFoodFacts(body: string): { found: false, readable: boolean } | { found: true, name: string | null } {
  var data: any;
  try {
    data = JSON.parse(body);
  } catch (exception) {
    return { found: false, readable: false };
  }

  if (!data || data.status !== 1 || !data.product) {
    return { found: false, readable: true };
  }

  const product = data.product;
  const name = product.product_name_nl ||
               product.product_name ||
               product.generic_name_nl ||
               product.generic_name;
  return { found: true, name: name || null };
}

// The product name to search Picnic for, or null when there is none.
export function productNameFromOpenFoodFacts(body: string): string | null {
  const answer = readOpenFoodFacts(body);
  return answer.found ? answer.name : null;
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

// The id of the Picnic product for a barcode. Picnic is searched for the
// product name only: when that finds nothing, the barcode fails rather than
// putting something else in the cart.
export async function findProductByBarcode(
  utils: Utils,
  barcode: string,
  lookup: (barcode: string) => Promise<string | null> = fetchOpenFoodFacts
): Promise<string | Error> {
  utils.homey.app.debug("Looking up barcode in Open Food Facts: " + barcode);

  const body = await lookup(barcode);
  const answer = body === null ? null : readOpenFoodFacts(body);
  if (answer === null || (!answer.found && !answer.readable)) {
    utils.homey.app.debug("ERROR looking up barcode " + barcode);
    return new Error('Error looking up barcode');
  }
  if (!answer.found) {
    return new Error('Barcode not found in Open Food Facts');
  }
  if (!answer.name) {
    return new Error('No product name found for barcode');
  }

  utils.homey.app.debug("Searching Picnic for '" + answer.name + "' (barcode " + barcode + ")");
  const productId = await searchOnce(utils, answer.name);
  if (productId instanceof Error) {
    return new Error('Product "' + answer.name + '" not found in Picnic');
  }
  return productId;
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
