import test from 'node:test';
import assert from 'node:assert';
import { accountSettings, readAccounts, addAccount, renameAccount, removeAccount, ACCOUNT_KEYS, DEFAULT_ACCOUNT, type SettingsStore } from '../lib/accounts';

// Homey's settings, as far as the accounts are concerned.
function store(initial?: Record<string, unknown>): SettingsStore & { stored: Record<string, unknown> } {
  const stored: Record<string, unknown> = Object.assign({}, initial);

  return {
    stored,
    get: (key: string) => (key in stored ? stored[key] : null),
    set: (key: string, value: unknown) => { stored[key] = value; },
    unset: (key: string) => { delete stored[key]; },
    getKeys: () => Object.keys(stored)
  };
}

test('an app from before there could be more accounts has the one it always had, named after its login', () => {
  const settings = store({ "username": "someone@example.com", "x-picnic-auth": "token" });

  assert.deepStrictEqual(readAccounts(settings), [{ id: DEFAULT_ACCOUNT, name: "someone@example.com" }]);
  // written down, so the name does not change along with the login
  assert.deepStrictEqual(settings.stored["accounts"], [{ id: DEFAULT_ACCOUNT, name: "someone@example.com" }]);
});

test('a fresh install has one account, with nothing stored about it yet', () => {
  assert.deepStrictEqual(readAccounts(store()), [{ id: DEFAULT_ACCOUNT, name: "Picnic" }]);
});

test('the account of old reads and writes the keys it always had, and costs nobody their login', () => {
  const settings = store({ "x-picnic-auth": "token", "order_status": "groceries_ordered" });
  const account = accountSettings(settings, DEFAULT_ACCOUNT);

  assert.strictEqual(account.get("x-picnic-auth"), "token");
  account.set("order_status", "delivery_announced");
  assert.strictEqual(settings.stored["order_status"], "delivery_announced");
});

test('an added account keeps its keys apart, and neither account sees the other\'s', () => {
  const settings = store({ "x-picnic-auth": "token", "recipies": [] });
  const entry = addAccount(settings, " Anne ", "a1");
  const anne = accountSettings(settings, entry.id);
  const first = accountSettings(settings, DEFAULT_ACCOUNT);

  assert.deepStrictEqual(entry, { id: "a1", name: "Anne" });
  assert.strictEqual(anne.get("x-picnic-auth"), null);

  anne.set("x-picnic-auth", "another");
  assert.strictEqual(settings.stored["account.a1.x-picnic-auth"], "another");
  assert.strictEqual(first.get("x-picnic-auth"), "token");

  assert.deepStrictEqual(anne.getKeys(), ["x-picnic-auth"]);
  // the list of accounts and the recipes are the app's, not the first account's
  assert.deepStrictEqual(first.getKeys(), ["x-picnic-auth"]);
});

test('added accounts get ids of their own and a name when none was given', () => {
  const settings = store();
  const second = addAccount(settings, "");
  const third = addAccount(settings, null);

  assert.notStrictEqual(second.id, DEFAULT_ACCOUNT);
  assert.notStrictEqual(second.id, third.id);
  assert.match(second.id, /^[0-9a-f]{8}$/);
  assert.deepStrictEqual([second.name, third.name], ["Picnic 2", "Picnic 3"]);
});

test('an account can be renamed, but not to nothing', () => {
  const settings = store();
  addAccount(settings, "Anne", "a1");

  assert.deepStrictEqual(renameAccount(settings, "a1", "Anne de Vries"), { id: "a1", name: "Anne de Vries" });
  assert.deepStrictEqual(renameAccount(settings, "a1", "   "), { id: "a1", name: "Anne de Vries" });
  assert.strictEqual(renameAccount(settings, "nobody", "x"), null);
});

test('removing an added account forgets everything about it and nothing about the others', () => {
  const settings = store({ "x-picnic-auth": "token" });
  addAccount(settings, "Anne", "a1");
  accountSettings(settings, "a1").set("x-picnic-auth", "another");
  accountSettings(settings, "a1").set("barcodeWebhookSecret", "secret");

  assert.strictEqual(removeAccount(settings, "a1"), true);
  assert.deepStrictEqual(readAccounts(settings).map(account => account.id), [DEFAULT_ACCOUNT]);
  assert.deepStrictEqual(Object.keys(settings.stored).sort(), ["accounts", "x-picnic-auth"]);
  assert.strictEqual(removeAccount(settings, "a1"), false);
});

test('removing the account of old forgets its keys, and adding one after takes them back fresh', () => {
  const settings = store({ "username": "someone", "x-picnic-auth": "token", "recipies": ["kept"] });
  addAccount(settings, "Anne", "a1");

  assert.strictEqual(removeAccount(settings, DEFAULT_ACCOUNT), true);
  ACCOUNT_KEYS.forEach(key => assert.ok(!(key in settings.stored), key));
  assert.deepStrictEqual(settings.stored["recipies"], ["kept"]);

  assert.strictEqual(addAccount(settings, "Bas").id, DEFAULT_ACCOUNT);
});

test('a list that was tampered with is read for what can be used of it', () => {
  const settings = store({ "accounts": [{ id: "a1", name: "Anne" }, { id: "a1", name: "Twice" }, { name: "no id" }, null, { id: "b2", name: "" }] });

  assert.deepStrictEqual(readAccounts(settings), [{ id: "a1", name: "Anne" }, { id: "b2", name: "Picnic" }]);
});
