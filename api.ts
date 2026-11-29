import type { PicnicHomey } from './lib/baseclass';
import { addProductByBarcode as addByBarcode, isBarcode } from './lib/barcode';
import { getSecret, newSecret, secretMatches, rateLimiter } from './lib/barcodesecret';

// What Homey hands an API handler: the Homey the app runs in, and the request.
interface ApiRequest {
  homey: PicnicHomey;
  query: Record<string, string>;
  body: any;
}

export async function login({ homey, body }: ApiRequest) {
  await homey.app.setCountry(body.country);
  // someone is on the settings page waiting for it, so a code is worth an SMS
  return await homey.app.login(body.username, body.password, { requestedByUser: true });
}

export async function cancel2FA({ homey }: ApiRequest) {
  return await homey.app.cancelPendingVerification();
}

export async function verify2FA({ homey, body }: ApiRequest) {
  return await homey.app.verify2FACode(body.otp);
}

export async function status({ homey, query }: ApiRequest) {
  return await homey.app.getStatus();
}

export async function orderStatus({ homey, query }: ApiRequest) {
  return await homey.app.getOrderStatusFromSettings();
}

export async function resetOrderStatus({ homey, query }: ApiRequest) {
  await homey.app.resetOrderStatus();
  return "OK";
}

// A barcode as it came with a request. Only a string is one: a number has
// lost the leading zeros many barcodes start with, and an object would
// become "[object Object]".
function barcodeFrom(value: unknown): string {
  return typeof value === 'string' ? value.trim() : "";
}

// What the settings page and a phone have in common: the product is looked
// up and put in the cart. A phone also fires the "Barcode scanned" card once
// that is done, saying whether it worked; a flow card that cannot be fired
// does not change what the phone is told.
async function addBarcode(homey: PicnicHomey, barcode: string, fireTrigger: boolean) {
  const result = await addByBarcode(homey.app.utils, barcode);

  if (fireTrigger && isBarcode(barcode)) {
    try {
      await homey.app.triggerBarcodeWebhook(barcode, result.success, result.success ? result.productName : "");
    } catch (err: any) {
      homey.app.debug("Webhook: Flow trigger failed: " + (err && err.message));
    }
  }

  return result;
}

// The barcode field on the settings page.
export async function addProductByBarcode({ homey, body }: ApiRequest) {
  const barcode = barcodeFrom(body?.barcode);
  homey.app.debug("API: Adding product by barcode: " + barcode);
  return await addBarcode(homey, barcode, false);
}

// The secret a phone needs, for the settings page to show. Made the first
// time it is asked for.
export async function getBarcodeSecret({ homey }: ApiRequest) {
  return { secret: getSecret(homey.settings) };
}

// A new secret, from the settings page. The old one stops working.
export async function newBarcodeSecret({ homey }: ApiRequest) {
  homey.app.debug("API: A new barcode secret was made");
  return { secret: newSecret(homey.settings) };
}

// An error that Homey answers with the given HTTP status, rather than 500.
function refusal(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

// A few scans a second is more than a person with a phone manages.
const webhookAllowed = rateLimiter(10, 5000);

// For a phone: a public route, so it needs no Homey API key, guarded by the
// app's own secret instead. The secret is only taken from the body: a URL
// ends up in proxy and router logs far more easily. The barcode may come in
// the query as well. Never log the secret, nor the body it came in.
//
// The secret is checked before the rate limit, so that requests without it
// cannot use up what the phone is allowed. A refusal costs nothing beyond the
// comparison, and a 256-bit secret is not going to be guessed.
export async function barcodeWebhook({ homey, body, query }: ApiRequest) {
  if (!secretMatches(homey.settings, body?.secret)) {
    homey.app.debug("Webhook: Refused a request without the right secret");
    throw refusal(401, 'Unauthorized: send the secret from the Picnic app settings in the body');
  }
  if (!webhookAllowed()) {
    throw refusal(429, 'Too many requests, try again in a few seconds');
  }

  const barcode = barcodeFrom(body?.barcode ?? query?.barcode);
  if (!barcode) {
    return { success: false, error: 'No barcode provided. POST with {"barcode": "123456", "secret": "…"}' };
  }

  homey.app.debug("Webhook: Received barcode: " + barcode);

  const result = await addBarcode(homey, barcode, true);
  return result.success ? { ...result, barcode } : result;
}
