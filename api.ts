import type { PicnicHomey } from './lib/baseclass';
import type Account from './lib/account';
import { DEFAULT_ACCOUNT } from './lib/accounts';
import { addProductByBarcode as addByBarcode, isBarcode } from './lib/barcode';
import { getSecret, newSecret, secretMatches, rateLimiter } from './lib/barcodesecret';
import { describeResult, describeRefusal, messageLanguage } from './lib/barcodemessage';

// What Homey hands an API handler: the Homey the app runs in, and the request.
interface ApiRequest {
  homey: PicnicHomey;
  query: Record<string, string>;
  body: any;
}

// An error that Homey answers with the given HTTP status, rather than 500.
function refusal(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

// The account id a request names, in the body or the query, or null when it
// names none. Anything else than a string with something in it is refused
// rather than read as naming none: a request that got the account wrong
// would otherwise act on the main account's cart or login.
function accountIdOf({ homey, body, query }: ApiRequest): string | null {
  const given = body && body.account !== undefined && body.account !== null ? body.account
    : (query && query.account !== undefined && query.account !== null ? query.account : null);

  if (given === null) return null;
  if (typeof given !== 'string' || given === '') throw refusal(400, homey.__('errors.account-invalid'));
  return given;
}

// The account a request from the settings page is about. One that names none
// is about the main account, as every request was before there could be more.
function accountOf(request: ApiRequest): Account {
  const account = request.homey.app.account(accountIdOf(request));

  if (!account) throw refusal(404, request.homey.__('errors.account-gone'));
  return account;
}

// The accounts, as the settings page lists them: the main account first, what
// each is called and who is signed in to it. Whether Picnic accepts the login
// is asked per account.
export async function accounts({ homey }: ApiRequest) {
  return homey.app.accountList().map(account => ({
    id: account.id,
    main: account.id === DEFAULT_ACCOUNT,
    name: account.name,
    username: account.settings.get("username") || "",
    country: account.settings.get("country") || "nl"
  }));
}

// An additional account, which needs a name.
export async function addAccount({ homey, body }: ApiRequest) {
  const entry = await homey.app.addAccount(body && body.name);
  if (!entry) throw refusal(400, homey.__('errors.account-name'));
  return entry;
}

export async function renameAccount(request: ApiRequest) {
  const entry = await request.homey.app.renameAccount(accountOf(request).id, request.body && request.body.name);
  if (!entry) throw refusal(404, request.homey.__('errors.account-gone'));
  return entry;
}

// Only an additional account can be removed, and it has to be named: the
// main account is what every flow card that names no account is about.
export async function removeAccount(request: ApiRequest) {
  const { homey } = request;
  const id = accountIdOf(request);

  if (id === null || id === DEFAULT_ACCOUNT) throw refusal(400, homey.__('errors.account-main'));
  if (!await homey.app.removeAccount(id)) throw refusal(404, homey.__('errors.account-gone'));
  return "OK";
}

// Forgets the login and the session, and keeps the account.
export async function signOut(request: ApiRequest) {
  return await accountOf(request).signOut();
}

export async function login(request: ApiRequest) {
  const account = accountOf(request);
  const { body } = request;

  await account.setCountry(body.country);
  // someone is on the settings page waiting for it, so a code is worth an SMS
  return await account.login(body.username, body.password, { requestedByUser: true });
}

export async function cancel2FA(request: ApiRequest) {
  return await accountOf(request).cancelPendingVerification();
}

export async function verify2FA(request: ApiRequest) {
  return await accountOf(request).verify2FACode(request.body.otp);
}

export async function status(request: ApiRequest) {
  return await accountOf(request).getStatus();
}

export async function orderStatus(request: ApiRequest) {
  return await accountOf(request).getOrderStatusFromSettings();
}

export async function resetOrderStatus(request: ApiRequest) {
  await accountOf(request).resetOrderStatus();
  return "OK";
}

// A barcode as it came with a request. Only a string is one: a number has
// lost the leading zeros many barcodes start with, and an object would
// become "[object Object]".
function barcodeFrom(value: unknown): string {
  return typeof value === 'string' ? value.trim() : "";
}

// The language the one-line message about a scan is in: Homey's own.
function languageOf(homey: PicnicHomey) {
  return messageLanguage(homey.i18n?.getLanguage?.());
}

// What the settings page and a phone have in common: the product is looked
// up and put in the cart. A phone also fires the "Barcode scanned" card once
// that is done, saying whether it worked; a flow card that cannot be fired
// does not change what the phone is told. Either way the answer carries a
// message: one line saying how it went, to show as it is.
async function addBarcode(homey: PicnicHomey, account: Account, barcode: string, fireTrigger: boolean) {
  const result = await addByBarcode(account.utils, barcode);

  if (fireTrigger && isBarcode(barcode)) {
    try {
      await homey.app.triggerBarcodeWebhook(account, barcode, result.success, result.success ? result.productName : "");
    } catch (err: any) {
      homey.app.debug("Webhook: Flow trigger failed: " + (err && err.message));
    }
  }

  return { ...result, message: describeResult(result, languageOf(homey)) };
}

// The barcode field on the settings page, for the account it was typed in for.
export async function addProductByBarcode(request: ApiRequest) {
  const { homey, body } = request;
  const account = accountOf(request);
  const barcode = barcodeFrom(body?.barcode);
  homey.app.debug("API: Adding product by barcode: " + barcode);
  return await addBarcode(homey, account, barcode, false);
}

// The secret a phone needs, for the settings page to show. Made the first
// time it is asked for. Each account has one of its own, and the secret a
// phone sends is what says whose cart its barcodes go in.
export async function getBarcodeSecret(request: ApiRequest) {
  return { secret: getSecret(accountOf(request).settings) };
}

// A new secret, from the settings page. The old one stops working.
export async function newBarcodeSecret(request: ApiRequest) {
  const account = accountOf(request);
  request.homey.app.debug("API: A new barcode secret was made");
  return { secret: newSecret(account.settings) };
}

// The account whose secret a phone sent, if any. Every account's is compared
// in full, so how long a refusal takes says nothing about which came close.
function accountWithSecret(homey: PicnicHomey, given: unknown): Account | null {
  let found: Account | null = null;

  homey.app.accountList().forEach(account => {
    if (secretMatches(account.settings, given) && found === null) found = account;
  });

  return found;
}

// A few scans a second is more than a person with a phone manages.
const webhookAllowed = rateLimiter(10, 5000);

// For a phone: a public route, so it needs no Homey API key, guarded by the
// app's own secret instead, which is also what says whose cart it goes in. The secret is only taken from the body: a URL
// ends up in proxy and router logs far more easily. The barcode may come in
// the query as well. Never log the secret, nor the body it came in.
//
// The secret is checked before the rate limit, so that requests without it
// cannot use up what the phone is allowed. A refusal costs nothing beyond the
// comparison, and a 256-bit secret is not going to be guessed.
export async function barcodeWebhook({ homey, body, query }: ApiRequest) {
  // a refusal's message is what Homey answers with as "error", so it is
  // written for the person holding the phone
  const account = accountWithSecret(homey, body?.secret);
  if (account === null) {
    homey.app.debug("Webhook: Refused a request without the right secret");
    throw refusal(401, describeRefusal('wrongSecret', languageOf(homey)));
  }
  if (!webhookAllowed()) {
    throw refusal(429, describeRefusal('tooMany', languageOf(homey)));
  }

  const barcode = barcodeFrom(body?.barcode ?? query?.barcode);
  if (!barcode) {
    return {
      success: false,
      error: 'No barcode provided. POST with {"barcode": "123456", "secret": "…"}',
      message: describeResult({ success: false, error: 'No barcode provided' }, languageOf(homey)),
    };
  }

  homey.app.debug("Webhook: Received barcode: " + barcode);

  const result = await addBarcode(homey, account, barcode, true);
  return result.success ? { ...result, barcode } : result;
}
