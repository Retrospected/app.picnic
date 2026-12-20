import test from 'node:test';
import assert from 'node:assert';
import { accountSettings, readAccounts, addAccount, renameAccount, removeAccount, DEFAULT_ACCOUNT, type SettingsStore } from '../lib/accounts';

// what the main account is called until it is renamed
const MAIN = "Main account";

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

test('an app from before there could be more accounts has its main account, not named after its login', () => {
  const settings = store({ "username": "someone@example.com", "x-picnic-auth": "token" });

  assert.deepStrictEqual(readAccounts(settings, MAIN), [{ id: DEFAULT_ACCOUNT, name: MAIN }]);
  // written down, so the name does not change along with Homey's language
  assert.deepStrictEqual(settings.stored["accounts"], [{ id: DEFAULT_ACCOUNT, name: MAIN }]);
  assert.deepStrictEqual(readAccounts(settings, "Hoofdaccount"), [{ id: DEFAULT_ACCOUNT, name: MAIN }]);
});

test('the main account reads and writes the keys it always had, and costs nobody their login', () => {
  const settings = store({ "x-picnic-auth": "token", "order_status": "groceries_ordered" });
  const account = accountSettings(settings, DEFAULT_ACCOUNT);

  assert.strictEqual(account.get("x-picnic-auth"), "token");
  account.set("order_status", "delivery_announced");
  assert.strictEqual(settings.stored["order_status"], "delivery_announced");
});

test('an additional account keeps its keys apart, and neither account sees the other\'s', () => {
  const settings = store({ "x-picnic-auth": "token", "recipies": [] });
  const entry = addAccount(settings, MAIN, " Anne ", "a1")!;
  const anne = accountSettings(settings, entry.id);
  const main = accountSettings(settings, DEFAULT_ACCOUNT);

  assert.deepStrictEqual(entry, { id: "a1", name: "Anne" });
  assert.strictEqual(anne.get("x-picnic-auth"), null);

  anne.set("x-picnic-auth", "another");
  assert.strictEqual(settings.stored["account.a1.x-picnic-auth"], "another");
  assert.strictEqual(main.get("x-picnic-auth"), "token");

  assert.deepStrictEqual(anne.getKeys(), ["x-picnic-auth"]);
  // the list of accounts and the recipes are the app's, not the main account's
  assert.deepStrictEqual(main.getKeys(), ["x-picnic-auth"]);
});

test('an additional account needs a name, and always gets a random id', () => {
  const settings = store();

  assert.strictEqual(addAccount(settings, MAIN, ""), null);
  assert.strictEqual(addAccount(settings, MAIN, "   "), null);
  assert.strictEqual(addAccount(settings, MAIN, null), null);
  assert.deepStrictEqual(readAccounts(settings, MAIN).map(account => account.id), [DEFAULT_ACCOUNT]);

  const anne = addAccount(settings, MAIN, "Anne")!;
  const bas = addAccount(settings, MAIN, "Bas")!;
  assert.match(anne.id, /^[0-9a-f]{8}$/);
  assert.notStrictEqual(anne.id, bas.id);
  assert.notStrictEqual(addAccount(settings, MAIN, "Main", DEFAULT_ACCOUNT)!.id, DEFAULT_ACCOUNT);
});

test('an account can be renamed, the main account too, but not to nothing', () => {
  const settings = store();
  addAccount(settings, MAIN, "Anne", "a1");

  assert.deepStrictEqual(renameAccount(settings, MAIN, "a1", "Anne de Vries"), { id: "a1", name: "Anne de Vries" });
  assert.deepStrictEqual(renameAccount(settings, MAIN, "a1", "   "), { id: "a1", name: "Anne de Vries" });
  assert.deepStrictEqual(renameAccount(settings, MAIN, DEFAULT_ACCOUNT, "Stefan"), { id: DEFAULT_ACCOUNT, name: "Stefan" });
  assert.strictEqual(renameAccount(settings, MAIN, "nobody", "x"), null);
});

test('removing an additional account forgets everything about it and nothing about the others', () => {
  const settings = store({ "x-picnic-auth": "token" });
  addAccount(settings, MAIN, "Anne", "a1");
  accountSettings(settings, "a1").set("x-picnic-auth", "another");
  accountSettings(settings, "a1").set("barcodeWebhookSecret", "secret");

  assert.strictEqual(removeAccount(settings, MAIN, "a1"), true);
  assert.deepStrictEqual(readAccounts(settings, MAIN).map(account => account.id), [DEFAULT_ACCOUNT]);
  assert.deepStrictEqual(Object.keys(settings.stored).sort(), ["accounts", "x-picnic-auth"]);
  assert.strictEqual(removeAccount(settings, MAIN, "a1"), false);
});

test('the main account cannot be removed', () => {
  const settings = store({ "username": "someone", "x-picnic-auth": "token" });
  addAccount(settings, MAIN, "Anne", "a1");

  assert.strictEqual(removeAccount(settings, MAIN, DEFAULT_ACCOUNT), false);
  assert.deepStrictEqual(readAccounts(settings, MAIN).map(account => account.id), [DEFAULT_ACCOUNT, "a1"]);
  assert.strictEqual(settings.stored["x-picnic-auth"], "token");
});

test('a list without the main account, as an earlier test build could leave it, gets it back in front', () => {
  const settings = store({ "accounts": [{ id: "a1", name: "Anne" }] });

  assert.deepStrictEqual(readAccounts(settings, MAIN), [{ id: DEFAULT_ACCOUNT, name: MAIN }, { id: "a1", name: "Anne" }]);
  assert.deepStrictEqual(settings.stored["accounts"], [{ id: DEFAULT_ACCOUNT, name: MAIN }, { id: "a1", name: "Anne" }]);
});

test('a list that was tampered with is read for what can be used of it', () => {
  const settings = store({ "accounts": [{ id: "a1", name: "Anne" }, { id: "a1", name: "Twice" }, { name: "no id" }, null, { id: "b2", name: "" }, { id: DEFAULT_ACCOUNT, name: "Stefan" }] });

  assert.deepStrictEqual(readAccounts(settings, MAIN), [
    { id: DEFAULT_ACCOUNT, name: "Stefan" },
    { id: "a1", name: "Anne" },
    { id: "b2", name: "b2" }
  ]);
});
