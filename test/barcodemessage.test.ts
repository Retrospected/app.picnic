import test from 'node:test';
import assert from 'node:assert';

import { describeResult, describeRefusal, messageLanguage } from '../lib/barcodemessage';

test('Homey languages other than Dutch get English', () => {
  assert.strictEqual(messageLanguage('nl'), 'nl');
  for (const language of ['en', 'de', 'fr', undefined, null, 42]) {
    assert.strictEqual(messageLanguage(language), 'en', String(language));
  }
});

test('a product that went in reads as added, with its Picnic name', () => {
  assert.strictEqual(describeResult({ success: true, productName: "Picnic kwark 1 kg" }, 'en'), "✓ Added to your Picnic cart: Picnic kwark 1 kg");
  assert.strictEqual(describeResult({ success: true, productName: "Picnic kwark 1 kg" }, 'nl'), "✓ In je Picnic-mandje: Picnic kwark 1 kg");
});

test('every reason the app gives is put in words, in both languages', () => {
  const reasons = [
    'No barcode provided',
    'A barcode is 8 to 14 digits',
    'Error looking up barcode',
    'Barcode not found in Open Food Facts',
    'No product name found for barcode',
    'Product "Kwark" not found in Picnic',
    'Not logged in to Picnic',
  ];
  for (const language of ['en', 'nl'] as const) {
    const prefix = language === 'en' ? '✗ Not added: ' : '✗ Niet toegevoegd: ';
    for (const error of reasons) {
      const message = describeResult({ success: false, error }, language);
      assert.ok(message.startsWith(prefix), message);
      assert.ok(!message.includes(error), language + ' passes "' + error + '" on untranslated');
    }
  }
  assert.strictEqual(describeResult({ success: false, error: 'Product "Kwark" not found in Picnic' }, 'nl'), '✗ Niet toegevoegd: Picnic heeft niets voor "Kwark"');
});

test('a reason the app does not know is passed on as it is', () => {
  assert.strictEqual(describeResult({ success: false, error: "Couldn't add item" }, 'en'), "✗ Not added: Couldn't add item");
});

test('refusals say what to do about them', () => {
  assert.match(describeRefusal('wrongSecret', 'en'), /^✗ Not added: the secret is wrong/);
  assert.match(describeRefusal('tooMany', 'nl'), /^✗ Niet toegevoegd: te veel scans/);
});
