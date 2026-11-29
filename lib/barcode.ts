import https from 'https'
import type Utils from './utils'
import { NOT_LOGGED_IN } from './refusal'

// Adding a product by its barcode (EAN). Picnic's search does not know
// barcodes, so the barcode is looked up in Open Food Facts first and the
// product name found there is what Picnic is searched for.

// What a barcode looks like: EAN-8 up to GTIN-14, digits only.
const BARCODE = /^\d{8,14}$/;

export function isBarcode(barcode: string): boolean {
  return BARCODE.test(barcode);
}

// How Open Food Facts answered: the HTTP status and the body.
export interface OpenFoodFactsAnswer {
  statusCode: number;
  body: string;
}

export type Lookup = (barcode: string, language: Language) => Promise<OpenFoodFactsAnswer | null>;

// The language a product's name is wanted in: that of the Picnic store the
// app talks to, which is set by the country on the settings page.
export type Language = 'nl' | 'de';

export function languageOf(country: unknown): Language {
  return country === 'de' ? 'de' : 'nl';
}

// More than a few hundred bytes is not an answer to the fields asked for:
// a body this large is given up on rather than read into memory.
const MAX_ANSWER = 64 * 1024;

// What Open Food Facts says about a barcode: unreadable (not an answer at all),
// unknown, or found, with the name of the product when it has one. Only a
// product name counts: the brand alone would let Picnic pick any product of
// that brand, which is very likely the wrong one.
function readOpenFoodFacts(body: string, language: Language): { found: false, readable: boolean } | { found: true, name: string | null } {
  let data: any;
  try {
    data = JSON.parse(body);
  } catch (exception) {
    return { found: false, readable: false };
  }

  if (!data || data.status !== 1 || !data.product) {
    return { found: false, readable: true };
  }

  const product = data.product;
  const name = product['product_name_' + language] ||
               product.product_name ||
               product['generic_name_' + language] ||
               product.generic_name;
  return { found: true, name: name || null };
}

// The product name to search Picnic for, or null when there is none.
export function productNameFromOpenFoodFacts(body: string, language: Language = 'nl'): string | null {
  const answer = readOpenFoodFacts(body, language);
  return answer.found ? answer.name : null;
}

// Open Food Facts' answer for a barcode, or null when it could not be asked.
// Only the fields the name is taken from are asked for, which keeps the
// answer to a few hundred bytes.
export function fetchOpenFoodFacts(barcode: string, language: Language = 'nl'): Promise<OpenFoodFactsAnswer | null> {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'world.openfoodfacts.org',
      port: 443,
      path: '/api/v2/product/' + encodeURIComponent(barcode) +
            '?fields=product_name,product_name_' + language + ',generic_name,generic_name_' + language + ',status',
      method: 'GET',
      timeout: 10000,
      headers: { "User-Agent": "Homey-Picnic-App/1.0" }
    }, (res) => {
      let body = "";
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_ANSWER) {
          req.destroy(new Error("Open Food Facts answered with more than " + MAX_ANSWER + " characters"));
        }
      });
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
    });
    // a promise settles once, so an error after the answer changes nothing
    req.on('error', () => resolve(null));
    req.on('timeout', () => req.destroy(new Error("Open Food Facts did not answer in time")));
    req.end();
  });
}

// Utils answers through a callback, from an async function: should that
// throw, the callback is never called, so a throw or a rejection is an
// answer too.
function asError(exception: unknown): Error {
  return exception instanceof Error ? exception : new Error(String(exception));
}

function searchOnce(utils: Utils, term: string): Promise<string | Error> {
  return new Promise((resolve) => {
    Promise.resolve().then(() => utils.searchItem(term, resolve)).catch((exception) => resolve(asError(exception)));
  });
}

function addOnce(utils: Utils, productId: string): Promise<string | Error> {
  return new Promise((resolve) => {
    Promise.resolve().then(() => utils.addItemToCart(productId, resolve)).catch((exception) => resolve(asError(exception)));
  });
}

// The id of the Picnic product for a barcode. Picnic is searched for the
// product name only: when that finds nothing, the barcode fails rather than
// putting something else in the cart.
export async function findProductByBarcode(
  utils: Utils,
  barcode: string,
  lookup: Lookup = fetchOpenFoodFacts
): Promise<string | Error> {
  utils.homey.app.debug("Looking up barcode in Open Food Facts: " + barcode);

  const language = languageOf(utils.homey.settings.get("country"));
  const response = await lookup(barcode, language);
  const answer = response === null ? null : readOpenFoodFacts(response.body, language);
  // Open Food Facts answers an unknown product with a 404 that says so in
  // its body; any other status that is not a 2xx is a failure to ask
  const ok = response !== null &&
             ((response.statusCode >= 200 && response.statusCode < 300) ||
              (response.statusCode === 404 && answer !== null && !answer.found && answer.readable));
  if (!ok || answer === null || (!answer.found && !answer.readable)) {
    utils.homey.app.debug("ERROR looking up barcode " + barcode +
                          (response === null ? "" : ", Open Food Facts answered " + response.statusCode));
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
  if (productId instanceof Error && productId.message === NOT_LOGGED_IN) {
    return productId;
  }
  if (productId instanceof Error) {
    return new Error('Product "' + answer.name + '" not found in Picnic');
  }
  return productId;
}

export type BarcodeResult = { success: true, productName: string } | { success: false, error: string };

// Looks the barcode up and puts the product in the cart. Answers with the name
// Picnic gave the product, or with why it did not work. Every way in comes
// through here, so this is where a barcode is checked.
export async function addProductByBarcode(
  utils: Utils,
  barcode: string,
  lookup?: Lookup
): Promise<BarcodeResult> {
  if (!barcode) {
    return { success: false, error: 'No barcode provided' };
  }
  if (!isBarcode(barcode)) {
    return { success: false, error: 'A barcode is 8 to 14 digits' };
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
