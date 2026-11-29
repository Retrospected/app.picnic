import type { PicnicHomey } from './lib/baseclass';
import { addProductByBarcode as addByBarcode } from './lib/barcode';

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

// The barcode field on the settings page.
export async function addProductByBarcode({ homey, body }: ApiRequest) {
  const barcode = String(body?.barcode ?? "").trim();
  homey.app.debug("API: Adding product by barcode: " + barcode);
  return await addByBarcode(homey.app.utils, barcode);
}

// For iOS Shortcuts and the like: fires the "barcode scanned" card and adds
// the product as well. Takes the barcode from the body or the query.
export async function barcodeWebhook({ homey, body, query }: ApiRequest) {
  const barcode = String(body?.barcode ?? query?.barcode ?? "").trim();
  if (!barcode) {
    return { success: false, error: 'No barcode provided. Use ?barcode=123456 or POST with {barcode: "123456"}' };
  }

  homey.app.debug("Webhook: Received barcode: " + barcode);

  // a flow that cannot be triggered should not keep the product out of the cart
  try {
    await homey.app.triggerBarcodeWebhook(barcode);
  } catch (err: any) {
    homey.app.debug("Webhook: Flow trigger failed: " + (err && err.message));
  }

  const result = await addByBarcode(homey.app.utils, barcode);
  return result.success ? { ...result, barcode } : result;
}
