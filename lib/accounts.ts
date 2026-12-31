import crypto from 'crypto';

// More than one Picnic account in one Homey: a household where each partner
// orders on their own account, or a Dutch and a German one. Each account keeps
// what the app knows about it under keys of its own, so the code that runs an
// account reads and writes its settings exactly as it did when there was only
// one, and does not need to know which account it is.
//
// The main account is the one that was there before there could be more. It
// keeps the keys it always had, so updating the app costs nobody their login,
// and going back to a version that knows of one account finds it as it was.
// It cannot be removed: every flow card that names no account is about it,
// and removing it would quietly move those flows to someone else's cart.
// Every additional account keeps its keys behind a prefix of its own.
//
// Kept free of Homey APIs, so it can be unit tested on its own.

// What the app keeps its settings in, as far as an account is concerned: the
// part of Homey's settings manager the app uses.
export interface SettingsStore {
  get(key: string): any;
  set(key: string, value: any): void;
  unset(key: string): void;
  getKeys(): string[];
}

// An account as the list of them stores it: an id that never changes, and
// the name it goes by in flows, on the settings page and on the dashboard.
export interface AccountEntry {
  id: string;
  name: string;
}

// The setting the list of accounts is kept in.
export const ACCOUNTS_SETTING = 'accounts';

// The id of the main account.
export const DEFAULT_ACCOUNT = 'default';

// What an added account's keys start with, followed by its id and a dot.
const PREFIX = 'account.';

// Settings that belong to the app rather than to any account, so that the
// account with the keys of old does not claim them as its own.
const APP_KEYS = [ACCOUNTS_SETTING, 'recipies'];

// Everything the app writes about an account.
export const ACCOUNT_KEYS = [
  'username', 'password', 'country', 'url',
  'x-picnic-auth', 'x-picnic-auth-pending', '2fa_pending', '2fa_code_requested_at', '2fa_signin_required',
  'order_status', 'order_price', 'order_checked_at',
  'delivery_eta_start', 'delivery_eta_end', 'delivery_date', 'delivery_announced_at', 'delivery_underway_at',
  'delivery_time', 'delivery_cut_off', 'delivery_id', 'orders_announced', 'last_delivery', 'arrival_announced',
  'additemLock', 'barcodeWebhookSecret'
];

function prefixOf(accountId: string): string {
  return accountId === DEFAULT_ACCOUNT ? '' : PREFIX + accountId + '.';
}

/**
 * The settings of one account, read and written under the keys it was given.
 *
 * @param settings the app's own settings
 * @param accountId which account
 * @returns a store that looks to the account like the app's settings did
 *          when it was the only one
 */
export function accountSettings(settings: SettingsStore, accountId: string): SettingsStore {
  const prefix = prefixOf(accountId);

  return {
    get: (key: string) => settings.get(prefix + key),
    set: (key: string, value: any) => settings.set(prefix + key, value),
    unset: (key: string) => settings.unset(prefix + key),
    getKeys: () => {
      const keys = settings.getKeys();

      // the keys of old have no prefix, which every other account's keys
      // and the app's own would otherwise pass for
      if (prefix === '') return keys.filter(key => !key.startsWith(PREFIX) && APP_KEYS.indexOf(key) == -1);

      return keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    }
  };
}

// What the settings page lets someone sign out of: the login and the session,
// not the account itself, its flow tokens or its phone's secret.
export const LOGIN_KEYS = ['username', 'password',
  'x-picnic-auth', 'x-picnic-auth-pending', '2fa_pending', '2fa_code_requested_at', '2fa_signin_required'];

// What the app knew about the order of a session, which goes with it: a
// status left behind would have a restart schedule the delivery triggers
// for an account nobody is signed in to.
export const ORDER_KEYS = ['order_status', 'order_price', 'order_checked_at',
  'delivery_eta_start', 'delivery_eta_end', 'delivery_date', 'delivery_announced_at', 'delivery_underway_at',
  'delivery_time', 'delivery_cut_off', 'delivery_id', 'orders_announced', 'last_delivery', 'arrival_announced'];

// A name worth showing, out of whatever was typed or stored, or '' for none.
function nameOf(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 60) : '';
}

function isEntry(value: unknown): value is AccountEntry {
  const entry = value as AccountEntry | null;
  return !!entry && typeof entry.id === 'string' && entry.id !== '' && typeof entry.name === 'string';
}

/**
 * The accounts: the main account first, then the additional ones in the order
 * they were added. An app that has never stored the list is one from before
 * there could be more accounts, and has only the main account.
 *
 * The main account is not named after whoever is signed in to it: that is an
 * email address, which would end up in logs and notifications, and would go
 * on saying so after signing in as someone else.
 *
 * @param settings the app's own settings
 * @param mainName what the main account is called until it is renamed, in
 *        the language Homey speaks
 * @returns the accounts, never without the main account
 */
export function readAccounts(settings: SettingsStore, mainName: string): AccountEntry[] {
  const stored = settings.get(ACCOUNTS_SETTING);
  const seen = new Set<string>();

  const entries = (Array.isArray(stored) ? stored : []).filter(isEntry).filter(entry => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });

  const main = entries.find(entry => entry.id === DEFAULT_ACCOUNT);
  const accounts = [{ id: DEFAULT_ACCOUNT, name: (main && nameOf(main.name)) || mainName }].concat(entries
    .filter(entry => entry.id !== DEFAULT_ACCOUNT)
    .map(entry => ({ id: entry.id, name: nameOf(entry.name) || entry.id })));

  // written down when it was not, so that the main account's name does not
  // change along with Homey's language
  if (!main || !Array.isArray(stored)) settings.set(ACCOUNTS_SETTING, accounts);

  return accounts;
}

/**
 * Adds an additional account, which has nothing stored about it yet. It needs
 * a name: a numbered one would be shared by two accounts once one of them
 * was removed.
 *
 * @param settings the app's own settings
 * @param mainName what the main account is called until it is renamed
 * @param name what it goes by
 * @param id only for a test, which wants to know it upfront
 * @returns the account that was added, or null without a name
 */
export function addAccount(settings: SettingsStore, mainName: string, name: unknown, id?: string): AccountEntry | null {
  const accountName = nameOf(name);
  if (accountName === '') return null;

  const accounts = readAccounts(settings, mainName);
  const taken = new Set(accounts.map(account => account.id));

  let newId = id || '';
  while (newId === '' || taken.has(newId)) newId = crypto.randomBytes(4).toString('hex');

  const entry = { id: newId, name: accountName };
  settings.set(ACCOUNTS_SETTING, accounts.concat([entry]));
  return entry;
}

/**
 * Gives an account another name.
 *
 * @returns the account as it is now, or null when there is no such account
 */
export function renameAccount(settings: SettingsStore, mainName: string, accountId: string, name: unknown): AccountEntry | null {
  const accounts = readAccounts(settings, mainName);
  const entry = accounts.find(account => account.id === accountId);

  if (!entry) return null;

  entry.name = nameOf(name) || entry.name;
  settings.set(ACCOUNTS_SETTING, accounts);
  return entry;
}

/**
 * Removes an additional account and everything stored about it: its login,
 * its order and the secret its phone sends. The main account stays: signing
 * out of it is what forgets its login.
 *
 * @returns whether there was such an account to remove
 */
export function removeAccount(settings: SettingsStore, mainName: string, accountId: string): boolean {
  if (accountId === DEFAULT_ACCOUNT) return false;

  const accounts = readAccounts(settings, mainName);
  const remaining = accounts.filter(account => account.id !== accountId);

  if (remaining.length === accounts.length) return false;

  const store = accountSettings(settings, accountId);
  store.getKeys().forEach(key => store.unset(key));

  settings.set(ACCOUNTS_SETTING, remaining);
  return true;
}
