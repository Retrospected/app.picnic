import Homey from 'homey';
import Actions from './lib/actions';
import Conditions from './lib/conditions';
import Account, { DEBUG, type TokenName } from './lib/account';
import type { PicnicHomey } from './lib/baseclass';
import { accountSettings, readAccounts, addAccount, renameAccount, removeAccount, DEFAULT_ACCOUNT, type AccountEntry } from './lib/accounts';
import * as cutoff from './lib/cutoff';
import { describeError, describeStack, toError, type Failure } from './lib/errors';
import * as eta from './lib/eta';
import type { PicnicJson } from './lib/picnicjson';

var failureHandlers: { rejection: (reason: unknown) => void, exception: (exception: Error) => void } | null = null;

// The SDK's types insist on a value for a token, which Homey does not: the
// tokens are given theirs once they exist.
type TokenOptions = Parameters<Homey.App['homey']['flow']['createToken']>[1];

// The flow tokens every account has. The account that was there before there
// could be more keeps the ids these always had, so the flows reading them go
// on reading them; every other account's carry its id after them.
const TOKENS: { name: TokenName, id: string, type: 'string' | 'number', title: string }[] = [
  { name: 'orderStatus', id: 'order_status', type: 'string', title: 'tokens.order.status' },
  { name: 'orderPrice', id: 'order_price', type: 'number', title: 'tokens.order.price' },
  { name: 'orderDeliveryDate', id: 'order_deliverydate', type: 'string', title: 'tokens.delivery.date' },
  { name: 'orderDeliveryStartWindow', id: 'order_deliverystartwindow', type: 'string', title: 'tokens.delivery.startwindow' },
  { name: 'orderDeliveryEndWindow', id: 'order_deliveryendwindow', type: 'string', title: 'tokens.delivery.endwindow' }
];

// The trigger cards. Each comes twice: as it always was, which is about the
// account that was there before there could be more and is kept for the flows
// built on it, and with "account_" in front, which asks which account.
const TRIGGERS = ['groceries_ordered', 'delivery_announced', 'delivery_soon', 'groceries_delivered',
  'delivery_announced_begin_time', 'delivery_announced_end_time', 'barcode_webhook'];

// What a trigger card's account argument holds for "any account".
const ANY_ACCOUNT = '*';

// What an account argument holds, as Homey stores what autocomplete offered.
interface AccountArgument {
  id?: string;
  name?: string;
}

class Picnic extends Homey.App {

  // Declared rather than defined: each comes into being where the app first
  // sets it, as it did before there were types, and the ones that start out
  // missing are read as missing on purpose.
  declare homey: PicnicHomey;

  declare actions: Actions;
  declare conditions: Conditions;

  declare _accounts: Map<string, Account>;
  declare _legacyTriggers: Record<string, Homey.FlowCardTrigger>;
  declare _accountTriggers: Record<string, Homey.FlowCardTrigger>;
  declare _tokens: Homey.FlowToken[];
  declare _tokensMade: Promise<void> | undefined;

  declare _crashLogged: WeakSet<object> | undefined;

  async onInit() {
    this.homey.log('Picnic is running...')

    this._logUnexpectedFailures();

    if (DEBUG) this.debug('DEBUG ENABLED')

    // the accounts come first: everything after this asks about them, and a
    // test that boots the app wants them there before the first await
    this._accounts = new Map();
    this._tokens = [];
    readAccounts(this.homey.settings).forEach(entry => this._accounts.set(entry.id, this._makeAccount(entry)));

    this.actions = new Actions({ homey: this.homey });
    this.actions.onInit();

    this.conditions = new Conditions({ homey: this.homey });
    this.conditions.onInit();

    this._initFlowTriggers();
    this._initWidget();

    this.accountList().forEach(account => account.start());

    // made after the accounts have started, which is when what the tokens
    // should say has been brought up to date
    this._syncTokens();
  }

  async onUninit() {
    this.info("Picnic is stopping, cleaning up the timers")
    this.accountList().forEach(account => account.stop());
  }

  _makeAccount(entry: AccountEntry): Account {
    return new Account({ app: this, id: entry.id, name: entry.name, settings: accountSettings(this.homey.settings, entry.id) });
  }

  // The accounts, in the order they were added.
  accountList(): Account[] {
    return this._accounts ? Array.from(this._accounts.values()) : [];
  }

  /**
   * One account, by its id. Without an id, the account the cards of old, the
   * old settings page and a dashboard widget nobody picked an account for are
   * about: the one that was there before there could be more, or when that was
   * removed, the first one there is.
   *
   * @returns the account, or null when there is no such account
   */
  account(id?: unknown): Account | null {
    if (typeof id === 'string' && id !== '') return this._accounts.get(id) || null;

    return this._accounts.get(DEFAULT_ACCOUNT) || this.accountList()[0] || null;
  }

  // The account a flow card's account argument points at. One that has since
  // been removed is a flow that cannot do what it says, which it should show.
  accountFor(argument: unknown): Account {
    const id = argument && typeof argument == 'object' ? (argument as AccountArgument).id : undefined;
    const account = typeof id === 'string' ? this._accounts.get(id) : undefined;

    if (!account) throw new Error(this.homey.__('errors.account-gone'));
    return account;
  }

  // What the account argument of a card offers: every account, and for a
  // trigger "any account" before them.
  accountChoices(query: string, any: boolean): { id: string, name: string, description?: string }[] {
    const choices: { id: string, name: string, description?: string }[] = this.accountList().map(account => ({
      id: account.id,
      name: account.name,
      description: account.settings.get("username") || undefined
    }));

    if (any) choices.unshift({ id: ANY_ACCOUNT, name: this.homey.__('flow.any-account') });

    const wanted = String(query || "").toLowerCase();
    return choices.filter(choice => choice.name.toLowerCase().indexOf(wanted) != -1);
  }

  // Whether a trigger card's account argument is about this account.
  _isAbout(argument: unknown, accountId: unknown): boolean {
    const id = argument && typeof argument == 'object' ? (argument as AccountArgument).id : undefined;
    return id === ANY_ACCOUNT || (typeof id === 'string' && id === accountId);
  }

  async addAccount(name: unknown): Promise<AccountEntry> {
    const entry = addAccount(this.homey.settings, name);
    const account = this._makeAccount(entry);

    this._accounts.set(entry.id, account);
    this.info("Added the account " + entry.name);

    account.start();
    await this._syncTokens();
    return entry;
  }

  async renameAccount(id: string, name: unknown): Promise<AccountEntry | null> {
    const entry = renameAccount(this.homey.settings, id, name);
    const account = this._accounts.get(id);

    if (!entry || !account) return null;

    account.name = entry.name;
    await this._syncTokens();
    return entry;
  }

  // Everything about the account goes: its login, its order, its tokens and
  // the secret its phone sends. Flows on cards about it stop working, which
  // they show the next time they run.
  async removeAccount(id: string): Promise<boolean> {
    const account = this._accounts.get(id);
    if (!account) return false;

    account.stop();
    this._accounts.delete(id);
    removeAccount(this.homey.settings, id);
    this.info("Removed the account " + account.name);

    await this._syncTokens();
    return true;
  }

  // Makes the flow tokens again for the accounts there are now. Their titles
  // name the account once there is more than one, so a change in the accounts
  // changes what every account's tokens are called. One at a time: two
  // changes in quick succession would otherwise make the same token twice.
  _syncTokens(): Promise<void> {
    this._tokensMade = (this._tokensMade || Promise.resolve())
      .then(() => this._remakeTokens())
      .catch(exception => this.info("The flow tokens could not be made: " + describeError(exception)));

    return this._tokensMade;
  }

  async _remakeTokens() {
    for (const token of this._tokens.splice(0)) {
      try {
        await this.homey.flow.unregisterToken(token);
      } catch (exception) {
        this.info("A flow token could not be removed: " + describeError(exception));
      }
    }

    const accounts = this.accountList();

    for (const account of accounts) {
      const suffix = account.id === DEFAULT_ACCOUNT ? '' : '_' + account.id;
      const named = accounts.length > 1 ? " (" + account.name + ")" : "";

      account.tokens = {};

      for (const token of TOKENS) {
        const made = await this.homey.flow.createToken(token.id + suffix, {
          type: token.type,
          title: this.homey.__(token.title) + named
        } as TokenOptions);

        this._tokens.push(made);
        account.tokens[token.name] = made;
      }

      await account.restoreTokens();
    }
  }

  async _initFlowTriggers() {
    this.debug("INIT Triggers")

    this._legacyTriggers = {};
    this._accountTriggers = {};

    TRIGGERS.forEach(id => {
      // the card of old knows nothing of accounts: it is only ever fired for
      // the one account it is about
      this._legacyTriggers[id] = this._triggerCard(id, id == 'delivery_soon'
        ? (args, state) => args.minutes === state.minutes
        : undefined);

      const card = this._triggerCard('account_' + id, (args, state) =>
        this._isAbout(args.account, state.account) && (id != 'delivery_soon' || args.minutes === state.minutes));

      card.registerArgumentAutocompleteListener('account', query => this.accountChoices(query, true));
      this._accountTriggers[id] = card;
    });

    // fired when a flow using this card is saved
    const replan = () => {
      this.accountList().forEach(account => account.rescheduleDeliverySoon().catch(error => this.homey.error(error)));
    };
    this._legacyTriggers['delivery_soon'].on('update', replan);
    this._accountTriggers['delivery_soon'].on('update', replan);
  }

  /**
   * Fires a trigger for an account: the card that asks which account, and when
   * it is the account the cards of old are about, the card of old as well.
   *
   * @param id the trigger, as the card of old is called
   * @param account what it happened to
   * @param tokens what the flow is handed, besides the account's name
   * @param state what the card's run listener decides on, besides the account
   */
  async fireTrigger(id: string, account: Account, tokens: PicnicJson, state?: PicnicJson) {
    const fired: Promise<unknown>[] = [
      this._accountTriggers[id].trigger(Object.assign({}, tokens, { 'account': account.name }), Object.assign({}, state, { 'account': account.id }))
    ];

    if (this.account() === account) fired.push(this._legacyTriggers[id].trigger(tokens, state || {}));

    await Promise.all(fired);
  }

  // The head starts the "delivered soon" flows about this account ask for,
  // each once: one job is planned for each, and the run listeners sort out
  // which flows it is for.
  async deliverySoonMinutes(account: Account): Promise<number[]> {
    const wanted: number[] = [];

    if (this.account() === account) {
      (await this._legacyTriggers['delivery_soon'].getArgumentValues()).forEach((args: PicnicJson) => wanted.push(args["minutes"]));
    }

    (await this._accountTriggers['delivery_soon'].getArgumentValues()).forEach((args: PicnicJson) => {
      if (this._isAbout(args["account"], account.id)) wanted.push(args["minutes"]);
    });

    return [...new Set(wanted)];
  }

  // Fires the "barcode scanned" card for a barcode that came in via the
  // webhook, once it is known whether its product went in the cart.
  async triggerBarcodeWebhook(account: Account, barcode: string, success: boolean, product: string) {
    this.debug("Triggering barcode webhook with: " + barcode);
    await this.fireTrigger('barcode_webhook', account, { barcode, success, product });
    return true;
  }

  // The SDK's types have registerRunListener insist on a listener and answer
  // with a plain flow card. A trigger card does without one, and what comes
  // back is the trigger card it was called on.
  _triggerCard(id: string, listener?: Homey.FlowCard.RunCallback): Homey.FlowCardTrigger {
    return this.homey.flow
      .getTriggerCard(id)
      .registerRunListener(listener as Homey.FlowCard.RunCallback) as Homey.FlowCardTrigger;
  }

  // The dashboard widget asks which account it is about, out of these. One
  // nobody picked an account for is about the account the cards of old are.
  _initWidget() {
    try {
      this.homey.dashboards.getWidget('delivery')
        .registerSettingAutocompleteListener('account', query => this.accountChoices(query, false));
    } catch (exception) {
      // a Homey without dashboards has no widget to ask
      this.info("The widget's account setting could not be offered: " + describeError(exception));
    }
  }

  // The account a dashboard widget is about.
  widgetAccount(id?: unknown): Account | null {
    return this.account(id) || this.account();
  }

  // One snapshot of everything that decides what each account does next.
  logState(reason: string) {
    this.accountList().forEach(account => account.logState(reason));
  }

  // Waiting on the user is only useful if the user is told. Nothing else
  // does: the app log and the settings page are both places someone has to
  // think to look.
  async _notify(key: string, subject: string, accountName?: string | null) {
    try {
      await this.homey.notifications.createNotification({
        excerpt: (accountName ? accountName + ": " : "") + this.homey.__(key)
      });
    } catch (exception) {
      this.info("The notification about " + subject + " could not be created: " + describeError(exception))
    }
  }


  // Always logged, unlike debug(): these are the lines a diagnostic report
  // needs to explain what the app was doing and what state it was in.
  info(message: string) {
    try {
      this.homey.log(message);
    } catch (exception) {
      this.homey.error(exception);
    }
  }

  // A rejected promise nobody awaits takes the app down with only its message
  // as the report. Log it first, and pass on a real Error so it has a stack.
  _logUnexpectedFailures() {
    // the handlers outlive the app object, so a restart would stack a second set
    this._removeFailureHandlers();

    failureHandlers = {
      rejection: (reason: unknown) => {
        const crash = toError(reason, "Unhandled rejection");

        this._logCrash("A failure nobody handled took the app down", reason);

        // the crash below should not be logged a second time
        this._markCrashLogged(crash);
        this._crash(crash);
      },
      exception: (exception: Error) => {
        this._logCrash("The app crashed", exception);
        this._crash(exception);
      }
    };

    process.on('unhandledRejection', failureHandlers.rejection);
    process.on('uncaughtException', failureHandlers.exception);
  }

  // Throwing from inside a handler skips the listeners after it and exits with
  // 7 rather than 1, so step out of the handler with ours removed.
  _crash(error: unknown) {
    this._removeFailureHandlers();
    setImmediate(() => { throw error; });
  }

  _removeFailureHandlers() {
    if (failureHandlers === null) return;

    process.off('unhandledRejection', failureHandlers.rejection);
    process.off('uncaughtException', failureHandlers.exception);
    failureHandlers = null;
  }

  // what a crash message cannot hold: where it came from and the state it left
  _logCrash(heading: string, error: unknown) {
    if (this._markCrashLogged(error) === false) return;

    this.info(heading + ": " + describeError(error));
    this.info(heading + ", it came from: " + describeStack(error));

    try {
      this.logState("State when the app crashed");
    } catch (exception) {
      this.info("The state at the crash could not be read: " + describeError(exception));
    }
  }

  // Whether this failure is new. One that cannot be remembered counts as new:
  // logging a crash twice beats not logging it at all.
  _markCrashLogged(error: unknown): boolean {
    // weak: the app runs on past the failures logged here, keeping them all leaks
    if (this._crashLogged === undefined) this._crashLogged = new WeakSet();

    // the wrapper around a failure and the failure itself are one crash
    const failure = error as Failure | null | undefined;
    const value = failure && failure.cause !== undefined && failure.cause !== null ? failure.cause : error;

    if (typeof value !== 'object' || value === null) return true;
    if (this._crashLogged.has(value)) return false;

    this._crashLogged.add(value);
    return true;
  }

  debug(message: string) {
    try {
      if (DEBUG) {
        const debugMessage = `[debug] ${message}`;
        this.homey.log(debugMessage);
      }
    } catch (exception) {
      this.homey.error(exception);
    }

  }

  formatEtaTime(iso: unknown): string {
    return eta.formatEtaTime(iso, this.homey.clock.getTimezone());
  }

  formatEtaDate(iso: unknown): string {
    return eta.formatEtaDate(iso, this.homey.clock.getTimezone());
  }

  // The deadline for adding to an order being delivered in this window. A
  // deadline of "the day before" is a day on a calendar in Homey's timezone
  // rather than a number of hours, so the timezone goes with it.
  cutOffFor(windowStart: unknown): string | null {
    return cutoff.deriveCutOff(windowStart, this.homey.clock.getTimezone());
  }

  // the token set every delivery window trigger hands to its flow
  _etaTokens(eta_start: unknown, eta_end: unknown): { eta_start: string, eta_end: string, eta_date: string } {
    return {
      'eta_start': this.formatEtaTime(eta_start),
      'eta_end': this.formatEtaTime(eta_end),
      'eta_date': this.formatEtaDate(eta_start)
    }
  }

  _language(): string | undefined {
    try {
      return this.homey.i18n.getLanguage() || undefined;
    } catch (exception) {
      return undefined;
    }
  }

  // "16:11–16:31", or as much of it as is known
  _formatWindow(start: unknown, end: unknown): string {
    const from = this.formatEtaTime(start);
    const until = this.formatEtaTime(end);

    if (from == "" || until == "") return from;
    return from + "–" + until;
  }

  // "today 23:00", "Fri 19 Sep 13:00": a moment someone has to act before,
  // which is always worth its day as well as its time
  _formatMoment(iso: unknown, now: Date): string {
    const day = this.formatEtaDay(iso, now);
    const time = this.formatEtaTime(iso);

    if (day == "" || time == "") return time;
    return day + " " + time;
  }

  // The day a delivery falls on, as someone glancing at a dashboard reads it:
  // the ones they can plan around by name, and a date for the rest.
  formatEtaDay(iso: unknown, now?: Date): string {
    const date = this.formatEtaDate(iso);
    if (date == "") return "";

    const today = now || new Date();
    const tomorrow = new Date(today.getTime() + 1000 * 60 * 60 * 24);

    if (date == this.formatEtaDate(today.toISOString())) return this.homey.__("widget.delivery.today");
    if (date == this.formatEtaDate(tomorrow.toISOString())) return this.homey.__("widget.delivery.tomorrow");

    try {
      return new Intl.DateTimeFormat(this.homey.i18n.getLanguage(), {
        timeZone: this.homey.clock.getTimezone() || undefined,
        weekday: 'short',
        day: 'numeric',
        month: 'short'
      }).format(new Date(iso as string));
    } catch (exception) {
      // a runtime that cannot name the day can still name the date
      return date;
    }
  }

  // The words the widget puts on the screen. They are handed over rather than
  // translated in the widget because the countdown is retold every few seconds
  // while the app is not asked anything, so the widget needs the sentence
  // before it has the number to put in it. __n__ is what it fills in.
  _deliveryWidgetLabels(): Record<string, string> {
    const labels: Record<string, string> = {};

    ["signed-out", "signed-out-detail", "stale", "stale-since", "empty", "empty-cart",
      "ordered", "ordered-short", "underway", "arriving", "overdue", "delivered", "delivered-caption",
      "now", "delivery-in", "today", "day", "days", "hour", "hours", "minute", "minutes",
      "cart", "item", "items", "minimum", "minimum-caption", "pick-slot", "slot-closed",
      "order-before", "order-within", "order-before-short", "order-within-short",
      "cut-off-at", "cut-off-in", "cut-off-in-one", "cut-off-in-short",
      "to-order-item", "to-order-items", "to-order-at", "to-order-in", "to-order-in-one",
      "to-order-short-at", "to-order-short-in", "cart-amount",
      "next-slots", "next-slots-first", "next-slots-first-window", "next-slots-short", "next-slots-short-first",
      "chosen-slot", "chosen-slot-before", "chosen-slot-within",
      "late-by", "late-by-one", "late-short",
      "deposit-returned", "deposit-pending"].forEach(key => {
        labels[key] = this.homey.__("widget.delivery." + key);
      });

    return labels;
  }
}

export = Picnic;
