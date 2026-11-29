import { NOT_LOGGED_IN } from './refusal'
import type { BarcodeResult } from './barcode'

// One line saying how a scan went, for a phone to show as it is: in a
// notification on an iPhone, a dialog or a toast on Android, and on the
// settings page. It starts with ✓ or ✗, so it reads at a glance, and is in
// the language Homey is set to: English or Dutch.

export type MessageLanguage = 'en' | 'nl';

export function messageLanguage(language: unknown): MessageLanguage {
  return language === 'nl' ? 'nl' : 'en';
}

const TEXTS = {
  en: {
    added: '✓ Added to your Picnic cart: ',
    notAdded: '✗ Not added: ',
    noBarcode: 'no barcode was sent',
    notBarcode: 'a barcode is 8 to 14 digits',
    lookupFailed: 'Open Food Facts could not be reached, try again',
    unknownBarcode: 'Open Food Facts does not know this barcode. You can add the product there, in its app',
    noName: 'Open Food Facts knows this barcode, but not the name of the product',
    notInPicnic: (name: string) => 'Picnic has nothing for "' + name + '"',
    notLoggedIn: 'the app is not logged in to Picnic',
    wrongSecret: 'the secret is wrong. Copy it again from the Picnic app settings',
    tooMany: 'too many scans at once, try again in a few seconds',
  },
  nl: {
    added: '✓ In je Picnic-mandje: ',
    notAdded: '✗ Niet toegevoegd: ',
    noBarcode: 'er is geen barcode ontvangen',
    notBarcode: 'een barcode is 8 tot 14 cijfers',
    lookupFailed: 'Open Food Facts was niet bereikbaar, probeer het opnieuw',
    unknownBarcode: 'Open Food Facts kent deze barcode niet. Je kunt het product daar toevoegen, in hun app',
    noName: 'Open Food Facts kent deze barcode, maar niet de naam van het product',
    notInPicnic: (name: string) => 'Picnic heeft niets voor "' + name + '"',
    notLoggedIn: 'de app is niet ingelogd bij Picnic',
    wrongSecret: 'het geheim klopt niet. Kopieer het opnieuw uit de instellingen van de Picnic-app',
    tooMany: 'te veel scans tegelijk, probeer het over een paar seconden opnieuw',
  },
};

// Why a barcode was not added, in words a person scanning understands. A
// reason that is not known here is passed on as it is.
function reason(error: string, language: MessageLanguage): string {
  const t = TEXTS[language];
  if (error === 'No barcode provided') return t.noBarcode;
  if (error === 'A barcode is 8 to 14 digits') return t.notBarcode;
  if (error === 'Error looking up barcode') return t.lookupFailed;
  if (error === 'Barcode not found in Open Food Facts') return t.unknownBarcode;
  if (error === 'No product name found for barcode') return t.noName;
  if (error === NOT_LOGGED_IN) return t.notLoggedIn;
  const notFound = /^Product "(.*)" not found in Picnic$/.exec(error);
  if (notFound) return t.notInPicnic(notFound[1]);
  return error;
}

export function describeResult(result: BarcodeResult, language: MessageLanguage): string {
  const t = TEXTS[language];
  return result.success ? t.added + result.productName : t.notAdded + reason(result.error, language);
}

// The phone's request was refused before anything was looked up.
export function describeRefusal(refusal: 'wrongSecret' | 'tooMany', language: MessageLanguage): string {
  const t = TEXTS[language];
  return t.notAdded + t[refusal];
}
