import crypto from 'crypto';

// More than one Picnic account in one Homey: a household where each partner
// orders on their own account, or a Dutch and a German one. Each account keeps
// what the app knows about it under keys of its own, so the code that runs an
// account reads and writes its settings exactly as it did when there was only
// one, and does not need to know which account it is.
//
// The account that was there before there could be more keeps the keys it
// always had. Updating the app therefore costs nobody their login, and going
// back to a version that knows of one account finds that account as it was.
// Every account added after it keeps its keys behind a prefix of its own.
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

// The id of the account that was there before there could be more.
export const DEFAULT_ACCOUNT = 'default';

// What an added account's keys start with, followed by its id and a dot.
const PREFIX = 'account.';

// Settings that belong to the app rather than to any account, so that the
// account with the keys of old does not claim them as its own.
const APP_KEYS = [ACCOUNTS_SETTING, 'recipies'];

// Everything the app writes about an account. Only needed to forget the
// account with the keys of old, whose keys have no prefix to find them by.
export const ACCOUNT_KEYS = [
  'username', 'password', 'country', 'url',
  'x-picnic-auth', 'x-picnic-auth-pending', '2fa_pending', '2fa_code_requested_at', '2fa_signin_required',
  'order_status', 'order_price', 'order_checked_at',
  'delivery_eta_start', 'delivery_eta_end', 'delivery_date', 'delivery_announced_at', 'delivery_underway_at',
  'delivery_time', 'delivery_cut_off', 'delivery_id',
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

// A name worth showing, out of whatever was typed or stored.
function nameOf(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return name === '' ? fallback : name.slice(0, 60);
}

function isEntry(value: unknown): value is AccountEntry {
  const entry = value as AccountEntry | null;
  return !!entry && typeof entry.id === 'string' && entry.id !== '' && typeof entry.name === 'string';
}

/**
 * The accounts, in the order they were added. An app that has never stored
 * the list is one from before there could be more accounts: it has the one
 * account it always had, named after whoever is signed in to it.
 *
 * @param settings the app's own settings
 * @returns the accounts, never none unless the last one was removed
 */
export function readAccounts(settings: SettingsStore): AccountEntry[] {
  const stored = settings.get(ACCOUNTS_SETTING);

  if (!Array.isArray(stored)) {
    const accounts = [{ id: DEFAULT_ACCOUNT, name: nameOf(settings.get('username'), 'Picnic') }];
    settings.set(ACCOUNTS_SETTING, accounts);
    return accounts;
  }

  const seen = new Set<string>();

  return stored.filter(isEntry).filter(entry => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  }).map(entry => ({ id: entry.id, name: nameOf(entry.name, 'Picnic') }));
}

/**
 * Adds an account, which has nothing stored about it yet.
 *
 * @param settings the app's own settings
 * @param name what it goes by
 * @param id only for a test, which wants to know it upfront
 * @returns the account that was added
 */
export function addAccount(settings: SettingsStore, name: unknown, id?: string): AccountEntry {
  const accounts = readAccounts(settings);
  const taken = new Set(accounts.map(account => account.id));

  // The account of old is added back under its own id, which is the one
  // whose keys have no prefix: the tokens and the phone's secret it had
  // before were removed along with it, so nothing can mistake it for that one.
  let newId = id || (taken.has(DEFAULT_ACCOUNT) ? '' : DEFAULT_ACCOUNT);
  while (newId === '' || taken.has(newId)) newId = crypto.randomBytes(4).toString('hex');

  const entry = { id: newId, name: nameOf(name, 'Picnic ' + (accounts.length + 1)) };
  settings.set(ACCOUNTS_SETTING, accounts.concat([entry]));
  return entry;
}

/**
 * Gives an account another name.
 *
 * @returns the account as it is now, or null when there is no such account
 */
export function renameAccount(settings: SettingsStore, accountId: string, name: unknown): AccountEntry | null {
  const accounts = readAccounts(settings);
  const entry = accounts.find(account => account.id === accountId);

  if (!entry) return null;

  entry.name = nameOf(name, entry.name);
  settings.set(ACCOUNTS_SETTING, accounts);
  return entry;
}

/**
 * Removes an account and everything stored about it: its login, its order and
 * the secret its phone sends.
 *
 * @returns whether there was such an account
 */
export function removeAccount(settings: SettingsStore, accountId: string): boolean {
  const accounts = readAccounts(settings);
  const remaining = accounts.filter(account => account.id !== accountId);

  if (remaining.length === accounts.length) return false;

  const store = accountSettings(settings, accountId);
  const keys = accountId === DEFAULT_ACCOUNT ? ACCOUNT_KEYS : store.getKeys();
  keys.forEach(key => store.unset(key));

  settings.set(ACCOUNTS_SETTING, remaining);
  return true;
}
