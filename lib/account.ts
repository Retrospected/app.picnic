import http from 'https';
import md5 from 'md5';
import schedule, { type Job } from 'node-schedule';
import type Homey from 'homey';
import Utils from './utils';
import type Picnic from '../app';
import { LOGIN_KEYS, ORDER_KEYS, type SettingsStore } from './accounts';
import { deriveOrderEvent, windowTriggersStillApply, deriveOrderFacts, openDeliveries, orderedEvent, type OrderEvent, type OrderFacts } from './orderevent';
import { deriveDeliveryState, lastDeliveryShown, orderCheckDue, type DeliveryInView, type LastDelivery } from './deliverystate';
import { parseCart, type Cart } from './cartresponse';
import { parsePosition, type Position } from './positionresponse';
import { arrivalOf, dueIn, minutesLeft, planWatch, WATCH_BEFORE } from './vanwatch';
import { parseDelivery, type Delivery } from './deliveryresponse';
import { parseTransactions, parseTransaction } from './walletresponse';
import { PICNIC_AGENT, PICNIC_DID } from './picnicheaders';
import * as twofactor from './twofactor';
import { describeError, describeStack, describeBody, toError, type Failure } from './errors';
import { refusal, hasCode, SECOND_FACTOR_REQUIRED, UNAUTHORIZED } from './refusal';
import { forLog } from './debuglog';
import type { PicnicJson } from './picnicjson';
import type { DeliveryWidgetPayload } from './widgetpayload';

// One Picnic account: signing in to it, following its orders, firing the
// flows about them and telling the dashboard. Everything an account knows is
// read from and written to its own settings, which for the account that was
// there before there could be more are the app's settings as they always were
// (see lib/accounts.ts). What all accounts share, the flow cards, the tokens
// and the words on the screen, is the app's.

// How often a dashboard has Picnic asked where the van is. Picnic's own app
// asks every ten seconds once the van is on the road; a dashboard read in
// passing does not need to know that closely, and asking every minute keeps the
// app a polite guest. The flows about the van do, see lib/vanwatch.ts.
const POSITION_MAX_AGE = 60 * 1000;

export const DEBUG = false

var DEFAULT_POLL_INTERVAL = 1000 * 60 * 60 * 6 // 6 hours
var ORDERED_POLL_INTERVAL = 1000 * 60 * 60 * 1 // 1 hour
var DELIVERY_POLL_INTERVAL = 1000 * 60 * 1 // 1 minute

if (DEBUG) {
  DEFAULT_POLL_INTERVAL = 1000 * 60 * 1 // 1 minute
  ORDERED_POLL_INTERVAL = 1000 * 30 * 1 // 30 seconds
  DELIVERY_POLL_INTERVAL = 1000 * 10 * 1 // 10 seconds
}

// How long the cart the widget shows may be out of date. It is only ever
// fetched because a dashboard is asking, so this is about how often someone
// watching one has Picnic asked on their behalf, not about a timer.
const CART_MAX_AGE = 1000 * 60 * 5 // 5 minutes

// How long what Picnic said about a delivery that has been made may be out of
// date. Only asked for while the widget shows that delivery, which is a few
// hours, and the deposit coming back is the one thing in it that changes.
const DELIVERY_MAX_AGE = 1000 * 60 * 10 // 10 minutes

// How old the cart and the orders may be when a widget asks for them fresh:
// one that just came into view, or that someone tapped. It is also how often
// that gets to have Picnic asked, however many dashboards and taps there are.
const FRESH_MAX_AGE = 1000 * 30 // 30 seconds

// How long an answer asked for fresh waits for Picnic. Whatever comes later
// is pushed to the widget like any other change.
const FRESH_WAIT = 1000 * 4 // 4 seconds

// How many of the newest payments are asked about to find the one for a
// delivery that was just made. The wallet does not say which delivery a
// payment was for until each is asked about, and the one wanted is the latest
// or close to it.
const WALLET_LOOKBACK = 3

// Homey sets this for an app started with `homey app run` and for no other, so
// what Picnic answers is written to the log while someone is developing
// against it, and never by an installed app.
const LOG_RESPONSES = process.env.DEBUG === '1'

// What the widget knows about where the van is, and since when.
type TrackedPosition = Partial<Position> & { deliveryId: string, refreshedAt: number, inProgress: boolean };

// What the widget knows about the cart and the delivery, and since when.
type TrackedCart = Cart & { refreshedAt: number };
type TrackedDelivery = Delivery & { deliveryId: string, refreshedAt: number };

// What was taken from the account for a delivery, once the wallet says so.
interface TrackedCharge {
  deliveryId: string;
  amount: number | null;
  transactionId: string | null;
  refreshedAt: number;
}

// The flow tokens every account has, by what the app calls them.
export type TokenName = 'orderStatus' | 'orderPrice' | 'orderDeliveryDate' | 'orderDeliveryStartWindow' | 'orderDeliveryEndWindow' | 'orderDeliveryLiveEta';

export default class Account {

  declare app: Picnic;
  declare id: string;
  declare name: string;
  declare settings: SettingsStore;
  declare utils: Utils;

  // its flow tokens, which the app makes and remakes when the accounts change
  declare tokens: Partial<Record<TokenName, Homey.FlowToken>>;

  declare _runningInterval: NodeJS.Timeout | undefined;
  declare _stopped: boolean;

  declare _deliveryWindowJobs: Job[];
  declare _deliverySoonJobs: Job[];
  declare _pollRateJobs: Job[];

  declare _problems: Record<string, string | null | undefined> | undefined;
  declare _waitingLogged: string | null | undefined;

  declare _position: TrackedPosition | null | undefined;
  declare _positionRefreshing: Promise<void> | null | undefined;
  declare _vanTimer: NodeJS.Timeout | undefined;
  declare _vanWatch: number;
  declare _arrivalTimers: NodeJS.Timeout[];
  declare _cart: TrackedCart | null | undefined;
  declare _cartRefreshing: Promise<void> | null | undefined;
  declare _orderRefreshing: Promise<void> | null | undefined;
  declare _delivery: TrackedDelivery | null | undefined;
  declare _deliveryRefreshing: boolean | undefined;
  declare _charge: TrackedCharge | null | undefined;
  declare _chargeRefreshing: boolean | undefined;

  constructor({ app, id, name, settings }: { app: Picnic, id: string, name: string, settings: SettingsStore }) {
    this.app = app;
    this.id = id;
    this.name = name;
    this._stopped = false;

    // Once the account is stopped, nothing is written about it any more. A
    // login, a 2FA check or a poll can still be waiting on Picnic when the
    // account is removed, and its answer would otherwise put the password,
    // the session or the order back under keys nothing shows or cleans up.
    this.settings = {
      get: (key: string) => settings.get(key),
      set: (key: string, value: any) => { if (!this._stopped) settings.set(key, value); },
      unset: (key: string) => { if (!this._stopped) settings.unset(key); },
      getKeys: () => settings.getKeys()
    };
    this.utils = new Utils({ homey: app.homey, settings: this.settings });
    this.tokens = {};

    this._deliveryWindowJobs = [];
    this._deliverySoonJobs = [];
    this._pollRateJobs = [];
    this._vanWatch = 0;
    this._arrivalTimers = [];
  }

  get homey() {
    return this.app.homey;
  }

  // Everything that has to happen once for an account to follow its orders,
  // which used to be the app's own start.
  start() {
    this.settings.set("additemLock", false)

    // conversion order_status code for all versions before 3.2.1
    // this prevents unnecessary triggers being fired when <3.2.1 is upgraded to 3.2.2 and above
    if (this.settings.get("order_status") == "order_announced") {
      this.settings.set("order_status", "delivery_announced");
    } else if (this.settings.get("order_status") == "order_delivered") {
      this.settings.set("order_status", "groceries_delivered");
    } else if (this.settings.get("order_status") == "order_placed") {
      this.settings.set("order_status", "groceries_ordered");
    }

    if (DEBUG) {
      this.debug("ORDER STATUS: " + this.settings.get("order_status"))
      this.debug("PICNIC USER: " + this.settings.get("username"))
    }

    this._initTimers();

    if (this.settings.getKeys().indexOf("country") == -1) {
      this.debug("No country set, setting default to NL.")
      this.settings.set("country", "nl")
    }

    this.setUrl()

    this.logState("State at startup")

    if (this.settings.getKeys().indexOf("x-picnic-auth") != -1) {
      this.debug("Auth found, retrieving order")
      this.pollOrder();
    }

    this.watchVan();
  }

  // An account that is removed, or an app that stops, leaves nothing running,
  // and whatever was still under way writes nothing and fires nothing.
  stop() {
    this._stopped = true;
    this.cancelDeliverySchedule();
    this._stopWatchingVan();
    clearInterval(this._runningInterval);
  }

  // Signing out, from the settings page: the login and the session are
  // forgotten, and the app stops asking Picnic anything. The account stays,
  // with its order as it was last seen, its flow tokens and its phone's
  // secret, ready for the next sign-in.
  async signOut() {
    LOGIN_KEYS.concat(ORDER_KEYS).forEach(key => this.settings.unset(key));
    this._waitingLogged = null;

    this.cancelDeliverySchedule();
    this._stopWatchingVan();
    clearInterval(this._runningInterval);
    this._runningInterval = undefined;

    // copies of what Picnic said for the session that is gone
    this._cart = null;
    this._forgetVan();
    this._delivery = null;
    this._charge = null;

    this.info("Signed out on the settings page: the login, the session and its order are forgotten, the account and its phone's secret stay");

    // an open dashboard would otherwise go on showing the order as followed
    await this._publishDeliveryState();
    return "OK";
  }

  // A log line says which account it is about, once there is more than one:
  // by its id, since a name is whatever someone typed, an email address as
  // likely as not, and a log ends up in reports read by someone else.
  _label(message: string): string {
    return this.app.accountList().length > 1 ? "[" + this.id + "] " + message : message;
  }

  info(message: string) {
    this.app.info(this._label(message));
  }

  debug(message: string) {
    this.app.debug(this._label(message));
  }

  error(error: unknown) {
    this.homey.error(error);
  }

  // What the flow tokens say, which only exist once the app has made them.
  setToken(name: TokenName, value: unknown) {
    const token = this.tokens[name];
    if (!token) return Promise.resolve();

    return token.setValue(value as string).catch(exception => this.info("The " + name + " token could not be set: " + describeError(exception)));
  }

  // What the flow tokens should say, out of what is stored: for tokens that
  // were just made, at startup or when the accounts changed.
  async restoreTokens() {
    const or = (key: string, fallback: unknown) => this.settings.get(key) !== null && this.settings.get(key) !== undefined ? this.settings.get(key) : fallback;

    await this.setToken('orderStatus', or("order_status", ""));
    await this.setToken('orderPrice', or("order_price", 0));
    await this.setToken('orderDeliveryDate', or("delivery_date", ""));
    await this.setToken('orderDeliveryStartWindow', this.app.formatEtaTime(this.settings.get("delivery_eta_start")));
    await this.setToken('orderDeliveryEndWindow', this.app.formatEtaTime(this.settings.get("delivery_eta_end")));
    await this.setToken('orderDeliveryLiveEta', this.app.formatEtaTime(arrivalOf(this._position)));
  }

  // The 2FA sign-in Picnic wants is the user's to do, so they are told, and
  // told which account it is for once there is more than one.
  async _notify(key: string, subject: string) {
    if (this._stopped) return;

    await this.app._notify(key, subject, this.app.accountList().length > 1 ? this.name : null);
  }


  async _initTimers() {
    // start relevant interval
    if (this.settings.get("order_status") == "groceries_ordered") {
      this.debug("Order found, updating poll interval")
      this.changeInterval(ORDERED_POLL_INTERVAL);
    }
    else if (this.settings.get("order_status") == "delivery_announced") {
      this.debug("Order announced")

      const settingKeys = this.settings.getKeys();

      // without both ends of the window new Date(null) would schedule for
      // 1 jan 1970, so check for the end as well as the start
      if (settingKeys.indexOf("delivery_eta_start") != -1 && settingKeys.indexOf("delivery_eta_end") != -1) {
        this.debug("Rescheduling the jobs for the delivery window we know about");
        await this.createDeliverySchedule(this.settings.get("delivery_eta_start"), this.settings.get("delivery_eta_end"));
      } else {
        this.debug("No delivery window stored, using ORDERED interval");
        this.changeInterval(ORDERED_POLL_INTERVAL);
      }
    }
    else if (this.settings.get("order_status") == "groceries_delivered") {
      this.debug("No order found, updating poll interval")
      this.changeInterval(DEFAULT_POLL_INTERVAL);
    }
  }

  // Polling runs as often as every minute, so a failure that keeps happening
  // is logged when it starts and once more when it clears, rather than on
  // every attempt: a report should show a problem, not be buried in it.
  _logProblem(subject: string, problem: string | null | undefined): boolean {
    if (this._problems === undefined) this._problems = {};

    const previous = this._problems[subject];

    if (previous === problem) return false;
    if (previous === undefined && !problem) {
      this._problems[subject] = problem;
      return false;
    }

    this._problems[subject] = problem;
    this.info(problem ? subject + " failed: " + problem : subject + " works again");
    return true;
  }

  // One snapshot of everything that decides what the app does next. No
  // username, password or token: whether they are stored is what matters and
  // a report is read by someone other than the user.
  logState(reason: string) {
    const stored = (key: string) => !!this.settings.get(key);
    const or = (key: string, fallback: string) => this.settings.get(key) || fallback;

    this.info(reason + ": version " + ((this.homey.manifest && this.homey.manifest.version) || "unknown")
      + ", country " + or("country", "unset")
      + ", endpoint " + or("url", "unset"));

    this.info(reason + ": username " + (stored("username") ? "stored" : "missing")
      + ", password " + (stored("password") ? "stored" : "missing")
      + ", auth token " + (stored("x-picnic-auth") ? "stored" : "missing")
      + (stored("x-picnic-auth-pending") || this.settings.get("2fa_pending") === true
        ? ", a 2FA code is still waiting to be verified" : "")
      + (this.settings.get("2fa_signin_required") === true
        ? ", and Picnic wants a 2FA code that only a sign-in asks for" : ""));

    this.info(reason + ": order status " + or("order_status", "unknown")
      + ", delivery window " + or("delivery_eta_start", "unknown") + " until " + or("delivery_eta_end", "unknown"));
  }

  // What Picnic answered, private details blanked, for `make run` only.
  _logResponse(subject: string, body: unknown) {
    if (!LOG_RESPONSES) return;
    this.info("Picnic answered " + subject + ": " + forLog(body));
  }

  // Everything the dashboard widget draws, in the terms it draws it in. The
  // widget ticks its own countdown down between polls, so it is handed the
  // moment Homey thinks it is now as well: a tablet whose clock runs a few
  // minutes off would otherwise count down to the wrong minute.
  async getDeliveryWidgetState(): Promise<DeliveryWidgetPayload> {
    const now = new Date();

    // what Picnic said, and otherwise what its own rule works out to: an
    // order can be added to until 13:00 the day before a delivery that
    // starts in the morning, and until 23:00 the day before one later
    const cutOffAt = this.settings.get("delivery_cut_off") || this.app.cutOffFor(this.settings.get("delivery_eta_start"));

    // The groceries that just came, when the app has moved on to the next
    // order already: what they cost and what came back in deposit is worth a
    // look for as long as that order can wait.
    const last: Partial<LastDelivery> | null = this.settings.get("last_delivery");
    const made = this._followingOrder() && lastDeliveryShown(last, {
      "id": this.settings.get("delivery_id"),
      "etaStart": this.settings.get("delivery_eta_start"),
      "cutOffAt": cutOffAt
    }, now.getTime()) ? last : null;
    const deliveryId = made ? made["id"] : this.settings.get("delivery_id");

    const state = deriveDeliveryState({
      "orderStatus": made ? "groceries_delivered" : this.settings.get("order_status"),
      "etaStart": made ? made["etaStart"] : this.settings.get("delivery_eta_start"),
      "etaEnd": made ? made["etaEnd"] : this.settings.get("delivery_eta_end"),
      // where the van is, as far as Picnic has said so for this delivery
      "position": this._position && this._position["deliveryId"] == deliveryId ? this._position : null,
      "underwayAt": this.settings.get("delivery_underway_at"),
      "deliveredAt": made ? made["deliveredAt"] : this.settings.get("delivery_time"),
      "cutOffAt": cutOffAt,
      "signInNeeded": this._picnicOutOfReach(),
      "checkedAt": this.settings.get("order_checked_at"),
      "cart": this._cart || null,
      // only what was asked about the delivery the app is following: the
      // details of the one before it would be about other groceries
      "delivery": this._delivery && this._delivery["deliveryId"] == deliveryId ? this._delivery : null,
      "now": now.toISOString()
    });

    // The cart is worth a look when nothing is planned, and while an order
    // is still open, because what is in it then are the things that have yet
    // to be added to that order. Once it closes Picnic is left alone about it.
    if (state["state"] == "empty" || state["state"] == "cart" || state["cutOffAt"]) this._refreshCartWhenStale();

    // A delivery that has been made is asked about while it is on the
    // dashboard: when it really arrived, and what came back in deposit.
    // The order in full is asked for while one is placed or has just been
    // delivered: how many products it holds, what it costs once something
    // has been added to it, and once delivered, when it came and what came
    // back in deposit. The summary the poll reads carries none of that.
    const orderInHand = ["ordered", "announced", "underway", "arriving", "overdue", "delivered"].indexOf(state["state"]) != -1;
    if (orderInHand && deliveryId) this._refreshDeliveryWhenStale(deliveryId);

    // What was taken from the account for a delivery is only in the wallet,
    // once Picnic has settled it: the order less what it refunded and less
    // the deposit that went back.
    if (state["state"] == "delivered" && deliveryId) this._refreshChargeWhenStale(deliveryId);

    // The window Picnic announces is a plan, made the day before; the van
    // leaving is what makes a delivery "on its way", and Picnic only says
    // where the van is once there is one. From a few hours before the
    // window, while a dashboard is looking, it is asked.
    const windowStart = state["etaStart"] === null ? NaN : Date.parse(state["etaStart"]);
    const vanDue = ["announced", "underway", "arriving", "overdue"].indexOf(state["state"]) != -1
      && !isNaN(windowStart) && windowStart - now.getTime() <= WATCH_BEFORE;
    if (vanDue && deliveryId) this._refreshPositionWhenStale(deliveryId);

    // Between deliveries the poll runs every six hours, which is how an
    // order placed in the Picnic app went unnoticed until long after its
    // deadline to add to it. While a dashboard is looking, Picnic is asked
    // about orders as often as it is asked about the cart.
    if (orderCheckDue(state["state"], this.settings.get("order_checked_at"), now.getTime(), false)) this._refreshOrder();

    const cart = state["cart"];
    const slot = cart && cart["slot"];
    const next = state["nextSlots"];
    const delivery = state["delivery"];
    const details = this._delivery && this._delivery["deliveryId"] == deliveryId ? this._delivery : null;
    const orderPrice = made ? made["price"] : this.settings.get("order_price");
    const charged = this._charge && this._charge["deliveryId"] == deliveryId ? this._charge["amount"] : null;

    // what the order in full says it costs when that is known: adding to
    // an order places a second one in the same delivery, which the price
    // stored when the first was placed knows nothing about
    const ordered = details && details["totalPrice"] !== null ? details["totalPrice"] : (typeof orderPrice == 'number' ? orderPrice : null);

    // Formatted here rather than in the widget: the times belong to the
    // timezone Homey runs in, not to the one the browser showing the
    // dashboard happens to be in.
    return {
      "account": this.id,
      "state": state["state"],
      "now": now.toISOString(),
      "countdownTo": state["countdownTo"],
      "progress": state["progress"],
      "day": this.app.formatEtaDay(state["etaStart"] || state["deliveredAt"], now),
      "window": this.app._formatWindow(state["etaStart"], state["etaEnd"]),
      // the end of the window, for saying how far past it a late delivery is
      "windowEnd": state["etaEnd"],
      "deliveredTime": this.app.formatEtaTime(state["deliveredAt"]),
      "cutOffAt": state["cutOffAt"],
      "cutOffLabel": this.app._formatMoment(state["cutOffAt"], now),
      // the price of an order the widget is not showing would be read as
      // the price of whatever it is showing instead
      "price": !orderInHand ? null
        : (state["state"] == "delivered" ? this._settledPrice(ordered, charged, delivery) : ordered),
      "orderCount": orderInHand && details ? details["productCount"] : null,
      "deposit": delivery ? {
        "returned": delivery["depositReturned"],
        "containers": delivery["returned"].map(container => ({ "name": container["name"], "quantity": container["quantity"] }))
      } : null,
      "cart": cart ? {
        "totalPrice": cart["totalPrice"],
        "productCount": cart["productCount"],
        "minimumShort": cart["minimumShort"],
        "slotChosen": cart["slotChosen"],
        "slotClosed": cart["slotClosed"],
        "slot": slot ? {
          "day": this.app.formatEtaDay(slot["windowStart"], now),
          "window": this.app._formatWindow(slot["windowStart"], slot["windowEnd"]),
          "cutOffAt": slot["cutOffAt"],
          "cutOffTime": this.app.formatEtaTime(slot["cutOffAt"]),
          "cutOffDay": this.app.formatEtaDay(slot["cutOffAt"], now),
          "cutOffLabel": this.app._formatMoment(slot["cutOffAt"], now)
        } : null
      } : null,
      "cartKnown": state["cartKnown"],
      // the slot picked for a cart that is still empty
      "chosenSlot": state["chosenSlot"] ? {
        "day": this.app.formatEtaDay(state["chosenSlot"]["windowStart"], now),
        "window": this.app._formatWindow(state["chosenSlot"]["windowStart"], state["chosenSlot"]["windowEnd"]),
        "cutOffAt": state["chosenSlot"]["cutOffAt"],
        "cutOffTime": this.app.formatEtaTime(state["chosenSlot"]["cutOffAt"]),
        "cutOffDay": this.app.formatEtaDay(state["chosenSlot"]["cutOffAt"], now),
        "cutOffLabel": this.app._formatMoment(state["chosenSlot"]["cutOffAt"], now)
      } : null,
      // the next day something can be delivered on: how many of its slots
      // are still open, and when the first of those is, from and until
      "nextSlots": next ? {
        "day": this.app.formatEtaDay(next["windowStart"], now),
        "time": this.app.formatEtaTime(next["windowStart"]),
        "window": this.app._formatWindow(next["windowStart"], next["windowEnd"]),
        "available": next["available"],
        "total": next["total"]
      } : null,
      "checkedLabel": this.app._formatMoment(state["checkedAt"], now),
      // amounts are written the way Homey's language writes them, not the
      // way the tablet showing the dashboard happens to be set up
      "locale": this.app._language(),
      "labels": this.app._deliveryWidgetLabels()
    };
  }

  // Everything the widget draws, as fresh as Picnic can make it, for a widget
  // that has just come into view or that someone tapped: the cart and the
  // orders are asked about unless that was done in the last half minute. A
  // cart filled in Picnic's app a minute ago would otherwise wait up to five
  // for the widget to see it.
  async refreshDeliveryWidgetState(): Promise<DeliveryWidgetPayload> {
    const before = await this.getDeliveryWidgetState();
    const asked: (Promise<void> | null)[] = [];

    if (before["state"] == "empty" || before["state"] == "cart" || before["cutOffAt"]) {
      asked.push(this._refreshCartWhenStale(FRESH_MAX_AGE));
    }

    if (orderCheckDue(before["state"], this.settings.get("order_checked_at"), Date.now(), false, FRESH_MAX_AGE)) {
      asked.push(this._refreshOrder());
    }

    const pending = asked.filter(Boolean);

    if (pending.length > 0) {
      var timer: NodeJS.Timeout | undefined = undefined;
      const waited = new Promise(resolve => { timer = setTimeout(resolve, FRESH_WAIT); });

      await Promise.race([Promise.all(pending), waited]);
      clearTimeout(timer);
    }

    return await this.getDeliveryWidgetState();
  }

  // What a delivery comes to once it has been made: what the wallet says was
  // taken from the account when Picnic has settled it, and until then the
  // order less the deposit that went back, once that has been counted. What
  // Picnic refunds for products that did not come is only in the wallet.
  _settledPrice(ordered: number | null, charged: number | null, delivery: DeliveryInView | null): number | null {
    if (charged !== null) return charged;
    if (ordered === null) return null;

    const returned = delivery && typeof delivery["depositReturned"] == 'number' ? delivery["depositReturned"] : 0;
    return Math.round((ordered - returned) * 100) / 100;
  }

  // Whether the app is in a position to know anything about an order at all.
  // Not to be confused with _signInRequired(), which puts it in that position.
  _picnicOutOfReach(): boolean {
    if (this.settings.get("2fa_signin_required") === true) return true;

    return !this.settings.get("username") || !this.settings.get("password");
  }

  // The moment after which Picnic will not let this order be changed any
  // more. Kept out of the event machinery on purpose: it is a fact about the
  // slot rather than something that happened, and an order that was already
  // open when this app version arrived has to pick it up too.
  _storeOrderFacts(facts: OrderFacts) {
    const cutOff = facts["cutOffTime"];

    if (cutOff) {
      this.settings.set("delivery_cut_off", cutOff);
    } else {
      this.settings.unset("delivery_cut_off");
    }

    // Kept when the delivery drops out of the summary, which is exactly
    // when it is needed: that is how a delivery ends.
    if (facts["deliveryId"]) this.settings.set("delivery_id", facts["deliveryId"]);
  }

  // Where the van is, as far as the widget is concerned: in memory like the
  // cart, and for the same reason. The moment the van was first seen on the
  // road is the one thing written down, so the bar that fills from it
  // survives a restart mid-route.
  //
  // Answers with the request that is under way, or with null when none is.
  _refreshPositionWhenStale(deliveryId: string, maxAge?: number): Promise<void> | null {
    if (this._positionRefreshing) return this._positionRefreshing;
    if (this._position && this._position["deliveryId"] == deliveryId && Date.now() - this._position["refreshedAt"] < (maxAge === undefined ? POSITION_MAX_AGE : maxAge)) return null;
    if (!this.settings.get("x-picnic-auth") || this._picnicOutOfReach()) return null;

    this._positionRefreshing = this.utils.getDeliveryPosition(deliveryId)
      .then(async body => {
        this._logResponse("GET /api/15/deliveries/{id}/position", body);

        // delivered, signed out or on to another order while Picnic was asked
        if (this._stopped || !this._followingOrder() || this.settings.get("delivery_id") != deliveryId) return;

        this._logProblem("Retrieving the delivery position", null);

        // nothing said yet is a van that has not left: not a failure
        const position = parsePosition(body);
        const before = this._position && this._position["deliveryId"] == deliveryId ? this._position : null;

        this._position = Object.assign({ "deliveryId": deliveryId, "refreshedAt": Date.now(), "inProgress": false }, position || {});

        const after = this._position;
        const arrival = this.app.formatEtaTime(arrivalOf(after));
        if (arrival != this.app.formatEtaTime(arrivalOf(before))) this.setToken('orderDeliveryLiveEta', arrival);

        if (after["inProgress"] && !(before && before["inProgress"])) {
          this.info("Picnic says the van is on its way, expected between " + after["etaStart"] + " and " + after["etaEnd"]);
        }

        // written down, so that a restart mid-route does not have it leave twice
        if (after["inProgress"] && !this.settings.get("delivery_underway_at")) {
          this.settings.set("delivery_underway_at", new Date().toISOString());

          this.info("Firing the driver is on the way trigger")
          await this.app.fireTrigger('driver_underway', this, this._vanTokens(after))
            .catch(error => this.info("The driver is on the way trigger could not be fired: " + describeError(error)));
        }

        // asked every ten seconds at times, which a dashboard has no use for
        // when nothing it shows has changed
        const same = before && ["inProgress", "etaStart", "etaEnd"].every(key => before[key as keyof Position] === after[key as keyof Position]);
        if (!same) await this._publishDeliveryState();
      })
      .catch(async error => {
        if (hasCode(error, SECOND_FACTOR_REQUIRED)) return await this._signInRequired();

        // the widget goes on showing the pending order, which is true as
        // far as the app knows
        this._logProblem("Retrieving the delivery position", describeError(error));
      })
      .then(() => { this._positionRefreshing = null; }, () => { this._positionRefreshing = null; });

    return this._positionRefreshing;
  }

  // Whether there is an order that still has to come.
  _followingOrder(): boolean {
    const status = this.settings.get("order_status");
    return status == "groceries_ordered" || status == "delivery_announced";
  }

  // What a flow about the van is handed: the live window and the live moment
  // of arrival, or the announced window for as long as Picnic says no more.
  _vanTokens(position: TrackedPosition) {
    const start = position["etaStart"] || this.settings.get("delivery_eta_start");
    const end = position["etaEnd"] || this.settings.get("delivery_eta_end");

    return Object.assign(this.app._etaTokens(start, end), { 'eta': this.app.formatEtaTime(arrivalOf(position)) });
  }

  _cancelArrivals() {
    this._arrivalTimers.forEach(timer => clearTimeout(timer));
    this._arrivalTimers = [];
  }

  _stopWatchingVan() {
    this._vanWatch++;
    clearTimeout(this._vanTimer);
    this._cancelArrivals();
  }

  // Follows the van for its flows and for the live arrival token, whether or
  // not a dashboard is looking. Always, since the app cannot tell whether a flow
  // reads the token, and one that is empty or old says nothing about why.
  // Started over whenever something it goes by changes: the order,
  // its window, or the flows.
  watchVan() {
    this._stopWatchingVan();
    if (this._stopped) return;

    const watch = this._vanWatch;
    this._watchVanOnce(watch).catch(error => {
      this._logProblem("Following the van", describeError(error));
      this._watchVanIn(POSITION_MAX_AGE, watch);
    });
  }

  _watchVanIn(delay: number, watch: number) {
    if (this._stopped || watch !== this._vanWatch) return;

    clearTimeout(this._vanTimer);
    this._vanTimer = setTimeout(() => {
      this._watchVanOnce(watch).catch(error => {
        this._logProblem("Following the van", describeError(error));
        this._watchVanIn(POSITION_MAX_AGE, watch);
      });
      // a timer takes no more than 24 days, and a day is soon enough to look again
    }, Math.min(delay, 24 * 60 * 60 * 1000));
  }

  async _watchVanOnce(watch: number) {
    const minutes = await this.app.driverArrivingMinutes();
    if (this._stopped || watch !== this._vanWatch) return;

    const deliveryId = this.settings.get("delivery_id");

    if (!this._followingOrder() || !deliveryId) return this._cancelArrivals();

    const plan = () => planWatch(this.settings.get("delivery_eta_start"), this.settings.get("delivery_eta_end"),
      arrivalOf(this._positionOf(deliveryId)), minutes.length > 0, Date.now());

    const first = plan();
    if (first === null) return this._forgetVan();
    if ("opensIn" in first) return this._watchVanIn(first["opensIn"], watch);

    // half the interval, so an answer from the round before is never new enough
    await this._refreshPositionWhenStale(deliveryId, first["interval"] / 2);
    if (this._stopped || watch !== this._vanWatch) return;

    this._planArrivals(deliveryId, minutes);
    this._logProblem("Following the van", null);

    const next = plan();
    if (next === null) return this._forgetVan();
    if ("interval" in next) this._watchVanIn(next["interval"], watch);
  }

  // A delivery nobody is asking about any more has no live arrival either: what
  // was last heard would otherwise stay in the token as if it were news.
  _forgetVan() {
    this._cancelArrivals();
    this._position = null;
    this.setToken('orderDeliveryLiveEta', "");
  }

  _positionOf(deliveryId: string): TrackedPosition | null {
    return this._position && this._position["deliveryId"] == deliveryId ? this._position : null;
  }

  // Which head starts already had their flow for this delivery.
  _announcedArrivals(deliveryId: string): number[] {
    const announced = this.settings.get("arrival_announced");
    return announced && announced["id"] == deliveryId && Array.isArray(announced["minutes"]) ? announced["minutes"] : [];
  }

  // One timer for each head start the flows ask for, against the arrival as
  // Picnic expects it now. Planned again on every answer, since that moves.
  _planArrivals(deliveryId: string, minutesUpfront: number[]) {
    this._cancelArrivals();

    const arrival = arrivalOf(this._positionOf(deliveryId));
    if (arrival === null) return;

    minutesUpfront.filter(minutes => this._announcedArrivals(deliveryId).indexOf(minutes) == -1).forEach(minutes => {
      const wait = dueIn(arrival, minutes, Date.now());

      if (wait === 0) this._fireArrival(deliveryId, minutes);
      else if (wait !== null) this._arrivalTimers.push(setTimeout(() => this._fireArrival(deliveryId, minutes), Math.min(wait, WATCH_BEFORE * 8)));
    });
  }

  _fireArrival(deliveryId: string, minutes: number) {
    const position = this._positionOf(deliveryId);
    const arrival = arrivalOf(position);
    const announced = this._announcedArrivals(deliveryId);

    if (this._stopped || !this._followingOrder() || position === null || arrival === null || announced.indexOf(minutes) != -1) return;

    // first, so that an arrival that moves away again does not fire it twice
    this.settings.set("arrival_announced", { "id": deliveryId, "minutes": announced.concat(minutes) });

    const left = minutesLeft(arrival, Date.now());
    this.info("Firing the driver arriving trigger for " + minutes + " minutes upfront, " + left + " minutes before the arrival")
    this.app.fireTrigger('driver_arriving', this, Object.assign(this._vanTokens(position), { 'minutes_left': left }), { 'minutes': minutes })
      .catch(error => this.info("The driver arriving trigger could not be fired: " + describeError(error)));
  }

  // The cart, as far as the widget is concerned. Kept in memory rather than
  // in the settings: it is a copy of something Picnic owns, and a stale one
  // surviving a restart would be worse than not having it at all.
  //
  // Answers with the request that is under way, for anyone who wants to wait
  // for it, or with null when none is.
  _refreshCartWhenStale(maxAge?: number): Promise<void> | null {
    if (this._cartRefreshing) return this._cartRefreshing;
    if (this._cart !== undefined && this._cart !== null && Date.now() - this._cart["refreshedAt"] < (maxAge === undefined ? CART_MAX_AGE : maxAge)) return null;

    // no token, or a sign-in Picnic is waiting for: asking would only
    // produce the failure the settings page already reports
    if (!this.settings.get("x-picnic-auth") || this._picnicOutOfReach()) return null;

    // deliberately not awaited here: the widget is waiting for an answer,
    // and the cart it does not have yet is worth less than a fast one.
    // What comes back is pushed to it the same way any other change is.
    this._cartRefreshing = this.utils.getCart()
      .then(body => {
        this._logResponse("GET /api/15/cart", body);

        const cart = parseCart(body);

        if (cart === null) {
          this._logProblem("Retrieving the cart", "the cart Picnic sent back could not be read");
          return;
        }

        this._logProblem("Retrieving the cart", null);
        // the cart going from something to nothing is what placing an
        // order looks like from here, so that is asked about right away
        const emptied = this._cart && (this._cart["productCount"] ?? 0) > 0 && !((cart["productCount"] ?? 0) > 0);

        this._cart = Object.assign(cart, { "refreshedAt": Date.now() });

        if (emptied) this._refreshOrder();

        return this._publishDeliveryState();
      })
      .catch(async error => {
        if (hasCode(error, SECOND_FACTOR_REQUIRED)) return await this._signInRequired();

        // the widget falls back to saying nothing is planned, which is
        // true as far as the app knows, so this is not worth a crash
        this._logProblem("Retrieving the cart", describeError(error));
      })
      .then(() => { this._cartRefreshing = null; }, () => { this._cartRefreshing = null; });

    return this._cartRefreshing;
  }

  // Asks Picnic about orders outside the poll's own schedule, on behalf of a
  // widget that is being looked at. The poll does the work, so an order
  // found this way fires its flows and is published like any other.
  // Answers with the poll under way, or null when none could be started.
  _refreshOrder(): Promise<void> | null {
    if (this._orderRefreshing) return this._orderRefreshing;
    if (!this.settings.get("x-picnic-auth") || this._picnicOutOfReach()) return null;

    // the poll settles either way, so the flag is always cleared
    this._orderRefreshing = Promise.resolve(this.pollOrder())
      .catch(error => this._logProblem("Asking Picnic about orders", describeError(error)))
      .then(() => { this._orderRefreshing = null; });

    return this._orderRefreshing;
  }

  // The delivery that was just made, as far as the widget is concerned. In
  // memory for the same reason as the cart. The moment Picnic says it arrived
  // replaces the moment the poll noticed, which can be an hour later.
  _refreshDeliveryWhenStale(deliveryId: string) {
    if (this._deliveryRefreshing === true) return;
    if (this._delivery && this._delivery["deliveryId"] == deliveryId && Date.now() - this._delivery["refreshedAt"] < DELIVERY_MAX_AGE) return;
    if (!this.settings.get("x-picnic-auth") || this._picnicOutOfReach()) return;

    this._deliveryRefreshing = true;

    this.utils.getDelivery(deliveryId)
      .then(body => {
        this._logResponse("GET /api/15/deliveries/" + deliveryId, body);

        const delivery = parseDelivery(body);

        if (delivery === null) {
          this._logProblem("Retrieving the delivery", "the delivery Picnic sent back could not be read");
          return;
        }

        this._logProblem("Retrieving the delivery", null);
        this._delivery = Object.assign(delivery, { "deliveryId": deliveryId, "refreshedAt": Date.now() });

        const last: Partial<LastDelivery> | null = this.settings.get("last_delivery");
        if (delivery["deliveredAt"] && last && last["id"] == deliveryId && last["deliveredAt"] != delivery["deliveredAt"]) {
          this.settings.set("last_delivery", Object.assign({}, last, { "deliveredAt": delivery["deliveredAt"] }));
        }

        // the app may be following the next order by now, which this is not about
        if (delivery["deliveredAt"] && deliveryId == this.settings.get("delivery_id") && delivery["deliveredAt"] != this.settings.get("delivery_time")) {
          this.info("Picnic says the delivery arrived at " + delivery["deliveredAt"] + ", the poll noticed at " + this.settings.get("delivery_time"));
          this.settings.set("delivery_time", delivery["deliveredAt"]);
        }

        return this._publishDeliveryState();
      })
      .catch(async error => {
        if (hasCode(error, SECOND_FACTOR_REQUIRED)) return await this._signInRequired();

        // the widget shows the delivery without the details, which is
        // what it did before it knew to ask for them
        this._logProblem("Retrieving the delivery", describeError(error));
      })
      .then(() => { this._deliveryRefreshing = false; }, () => { this._deliveryRefreshing = false; });
  }

  // What was taken from the account for the delivery that was just made, as
  // far as the widget is concerned: in memory like the delivery itself. The
  // wallet lists payments without saying what they were for, so the newest
  // few are asked about until one turns out to be for this delivery, and
  // that one is asked about again after, since a refund can still change it.
  _refreshChargeWhenStale(deliveryId: string) {
    if (this._chargeRefreshing === true) return;
    if (this._charge && this._charge["deliveryId"] == deliveryId && Date.now() - this._charge["refreshedAt"] < DELIVERY_MAX_AGE) return;
    if (!this.settings.get("x-picnic-auth") || this._picnicOutOfReach()) return;

    this._chargeRefreshing = true;

    const known = this._charge && this._charge["deliveryId"] == deliveryId ? this._charge : null;

    this._findCharge(deliveryId, known && known["transactionId"])
      .then(found => {
        // not settled yet is asked about again later, and not before; a
        // payment that no longer reads as this delivery's keeps what it
        // said, and the wallet is looked through again next time
        this._charge = Object.assign({ "deliveryId": deliveryId, "amount": null as number | null }, found || (known ? { "amount": known["amount"] } : {}), {
          "transactionId": found ? found["transactionId"] : null,
          "refreshedAt": Date.now()
        });
        this._logProblem("Retrieving the payment", null);

        if (found && (!known || known["amount"] !== found["amount"])) {
          this.info("Picnic took " + found["amount"] + " for delivery " + deliveryId);
          return this._publishDeliveryState();
        }
      })
      .catch(async error => {
        if (hasCode(error, SECOND_FACTOR_REQUIRED)) return await this._signInRequired();

        // the widget goes on showing what the order came to
        this._logProblem("Retrieving the payment", describeError(error));
      })
      .then(() => { this._chargeRefreshing = false; }, () => { this._chargeRefreshing = false; });
  }

  async _findCharge(deliveryId: string, transactionId: string | null | undefined): Promise<{ transactionId: string, amount: number } | null> {
    var candidates: string[] = transactionId ? [transactionId] : [];

    if (candidates.length == 0) {
      const body = await this.utils.getWalletTransactions();
      this._logResponse("POST /api/15/wallet/transactions", body);

      candidates = (parseTransactions(body) || []).slice(0, WALLET_LOOKBACK).map(transaction => transaction["id"]);
    }

    for (const id of candidates) {
      const body = await this.utils.getWalletTransaction(id);
      this._logResponse("GET /api/15/wallet/transactions/{id}", body);

      const transaction = parseTransaction(body);
      if (transaction && transaction["deliveryId"] == deliveryId) {
        return { "transactionId": id, "amount": transaction["amount"] };
      }
    }

    return null;
  }

  // The dashboard is not told to ask again, so a state change has to reach an
  // open widget by itself. The widget asks again on a timer as well, so an
  // event nobody was listening for costs a minute rather than a wrong screen.
  async _publishDeliveryState() {
    if (this._stopped) return;

    try {
      await this.homey.api.realtime("delivery_state", await this.getDeliveryWidgetState());
    } catch (exception) {
      // the widget will ask again by itself, so this is not worth failing a poll over
      this.info("The dashboard widget could not be told about the new state: " + describeError(exception));
    }
  }

  async pollOrder(): Promise<void> {
    if (this._stopped) return;

    return new Promise((resolve, reject) => {
      if (this.settings.getKeys().indexOf("x-picnic-auth") > -1 && this.settings.getKeys().indexOf("username") > -1 && this.settings.getKeys().indexOf("password") > -1) {
        this.debug("Polling for new order info")

        // An account that never had an order has no status to pick an interval
        // by, at a start or after signing in, and would be polled this once and
        // never again. Before the answer, which may not come.
        if (this._runningInterval === undefined) this.changeInterval(DEFAULT_POLL_INTERVAL);

        this.getOrderStatus().then(summary => this._processSummary(summary))
          .then(() => this._logProblem("Polling Picnic", null), error => this._pollFailed(error))
          .then(() => resolve(), error => {
            // nothing else is left to report a
            // failure in the failure handler
            this.app._logCrash("Handling a polling failure went wrong itself", error);
            resolve();
          });
      } else if (this._waitingOnTheUser() !== null) {
        // Logging in again cannot get past a second factor: only the
        // person holding the phone can. It used to be tried every hour,
        // and every hour Picnic sent them another text message.
        this._reportWaitingOnTheUser()
        resolve()
      } else if (this.settings.getKeys().indexOf("username") > -1 && this.settings.getKeys().indexOf("password") > -1) {
        this.info("No auth token stored, logging in with the stored credentials")
        this.login(this.settings.get("username"), this.settings.get("password"))
          .then(result => {
            this.info("Logging in with the stored credentials: " + result)
            this._logProblem("Logging in with the stored credentials", result == "success" ? null : result)
            resolve()
          }, error => {
            this._logProblem("Logging in with the stored credentials", describeError(error))
            resolve()
          });
      } else {
        this.info("Not polling: no username and password stored, so nothing can be retrieved")
        resolve()
      }
    });
  }

  // Acts on what Picnic answered. A delivery that ended is followed by a look
  // at the same answer for the next one due, so that one is followed from the
  // same poll on rather than from the next, which can be hours away.
  async _processSummary(summary: unknown) {
    this.debug("Processing order info")

    this._knowOpenOrders(summary);

    var changed = false;

    for (;;) {
      const status = this.settings.get("order_status");
      const followedId = this.settings.get("delivery_id");

      const orderEvent = deriveOrderEvent(summary, status, {
        "start": this.settings.get("delivery_eta_start"),
        "end": this.settings.get("delivery_eta_end")
      }, undefined, followedId);

      // read on every poll rather than off an event: an order placed
      // before this app version knew about cut off times would
      // otherwise never get one
      const facts = deriveOrderFacts(summary, status, followedId);

      if (orderEvent == null) {
        this.debug("Order status did not change, current order status: " + status)
        this._storeOrderFacts(facts);
        break;
      }

      this.info("Order status changed from " + (status || "unknown") + " to " + orderEvent["event"])
      await this._handleOrderEvent(orderEvent, facts, summary);

      // only now: a failure halfway has the next poll see the same change again
      this._storeOrderFacts(facts);
      changed = true;

      // an account that was removed meanwhile no longer writes its status, so
      // it would be told about the same delivery forever
      if (this._stopped || orderEvent["event"] != "groceries_delivered") break;
    }

    await this._announceLaterOrders(summary);

    // the dashboard has no reason to ask, so a change has to find its
    // way to an open widget by itself
    if (changed) {
      // no van to speak of for the order that is followed now, unless it is
      // the same one with another window
      this.setToken('orderDeliveryLiveEta', this.app.formatEtaTime(arrivalOf(this._position)));
      this.watchVan();
      await this._publishDeliveryState()
    }
  }

  // The orders the groceries ordered trigger has fired for. An order is
  // announced when it is placed, which can be long before it is the one being
  // followed, and not a second time when it is.
  _announcedOrders(): string[] {
    const known = this.settings.get("orders_announced");
    return Array.isArray(known) ? known : [];
  }

  _rememberOrder(deliveryId: string | null) {
    const known = this._announcedOrders();
    if (deliveryId !== null && known.indexOf(deliveryId) == -1) this.settings.set("orders_announced", known.concat(deliveryId));
  }

  // Brings that list up to date with what is still open. Without a list, on
  // the first poll after an update or a sign-in, the orders that are already
  // there are old news, except the one an app following nothing starts on.
  _knowOpenOrders(summary: unknown) {
    if (!Array.isArray(summary)) return;

    const open = openDeliveries(summary)
      .map(delivery => delivery["delivery_id"])
      .filter(id => typeof id == 'string' && id != "");
    const stored = this.settings.get("orders_announced");

    const known = Array.isArray(stored) ? open.filter(id => stored.indexOf(id) != -1) : open.slice(this._followingOrder() ? 0 : 1);

    if (!Array.isArray(stored) || known.length != stored.length) this.settings.set("orders_announced", known);
  }

  // Fires the groceries ordered trigger, unless it already did for this order.
  async _announceOrder(ordered: Extract<OrderEvent, { event: "groceries_ordered" }>, deliveryId: string | null) {
    const data = Object.assign({ 'price': ordered["price"] }, this.app._etaTokens(ordered["eta1_start"], ordered["eta1_end"]));

    if (deliveryId === null || this._announcedOrders().indexOf(deliveryId) == -1) {
      this.info("Firing the groceries ordered trigger, delivery on " + data["eta_date"] + " between " + data["eta_start"] + " and " + data["eta_end"] + ", price " + data["price"])
      await this.app.fireTrigger('groceries_ordered', this, data)
      this._rememberOrder(deliveryId);
    }

    return data;
  }

  // An order placed for after the one being followed is still an order that
  // was placed, so its flows hear about it now. The tokens, the widget and
  // the schedule stay with the first delivery due.
  async _announceLaterOrders(summary: unknown) {
    for (const delivery of openDeliveries(summary)) {
      const id = delivery["delivery_id"];
      if (typeof id != 'string' || id == "" || id == this.settings.get("delivery_id")) continue;

      await this._announceOrder(orderedEvent(delivery), id);
    }
  }

  async _handleOrderEvent(orderEvent: OrderEvent, facts: OrderFacts, summary: unknown) {
    this.debug("Order_status has changed! Changing tokens, settings and firing the trigger accordingly.")
    if (orderEvent["event"] == 'groceries_ordered') {
      this.debug("Order changed to groceries_ordered, following it")
      const { price, eta_start, eta_end, eta_date } = await this._announceOrder(orderEvent, facts["deliveryId"])

      // this order comes before one that was already announced, whose
      // triggers are planned again when it is that one's turn
      if (this.settings.get("order_status") == "delivery_announced") this.cancelDeliverySchedule();

      this.setToken('orderPrice', price)
      this.setToken('orderStatus', "groceries_ordered")
      this.setToken('orderDeliveryDate', eta_date)
      this.setToken('orderDeliveryStartWindow', eta_start)
      this.setToken('orderDeliveryEndWindow', eta_end)

      this.settings.set("order_status", "groceries_ordered")
      this.settings.set("order_price", price)
      this.settings.set("delivery_eta_start", orderEvent["eta1_start"])
      this.settings.set("delivery_eta_end", orderEvent["eta1_end"])
      this.settings.set("delivery_date", eta_date)

      // a new order has nothing announced, no van on the road and
      // nothing delivered yet, and what the previous one left
      // behind is about that one
      this.settings.unset("delivery_announced_at")
      this.settings.unset("delivery_underway_at")
      this.settings.unset("delivery_time")
      this._position = null

      this.debug("Updating poll interval to " + ORDERED_POLL_INTERVAL / 1000 / 60 + " minutes");
      this.changeInterval(ORDERED_POLL_INTERVAL);
    }
    else if (orderEvent["event"] == 'delivery_announced') {
      this.debug("Order changed to delivery_announced, firing trigger")
      const tokens = this.app._etaTokens(orderEvent["eta2_start"], orderEvent["eta2_end"])

      this.info("Firing the delivery announced trigger, window on " + tokens["eta_date"] + " between " + tokens["eta_start"] + " and " + tokens["eta_end"])
      await this.app.fireTrigger('delivery_announced', this, tokens)

      this.setToken('orderStatus', "delivery_announced")
      this.setToken('orderDeliveryDate', tokens["eta_date"])
      this.setToken('orderDeliveryStartWindow', tokens["eta_start"])
      this.setToken('orderDeliveryEndWindow', tokens["eta_end"])

      this.settings.set("order_status", "delivery_announced")
      this.settings.set("delivery_eta_start", orderEvent["eta2_start"])
      this.settings.set("delivery_eta_end", orderEvent["eta2_end"])
      this.settings.set("delivery_date", tokens["eta_date"])

      // already announced when its turn came, so it never went through
      // being ordered, and what is stored is about the one before it
      const delivery = openDeliveries(summary)[0]
      if (delivery && facts["deliveryId"] && facts["deliveryId"] != this.settings.get("delivery_id")) {
        const price = orderedEvent(delivery)["price"]
        this.setToken('orderPrice', price)
        this.settings.set("order_price", price)
        this.settings.unset("delivery_underway_at")
        this.settings.unset("delivery_time")
        this._position = null
      }
      this._rememberOrder(facts["deliveryId"])

      // when Picnic said so, for the record; the widget's bar fills
      // from the moment the van leaves, which is later
      this.settings.set("delivery_announced_at", new Date().toISOString())

      // takes care of the poll interval for this window as well
      await this.createDeliverySchedule(orderEvent["eta2_start"], orderEvent["eta2_end"]);
    }
    else if (orderEvent["event"] == 'delivery_eta_updated') {
      const tokens = this.app._etaTokens(orderEvent["eta2_start"], orderEvent["eta2_end"])

      this.info("Picnic moved the delivery window to " + tokens["eta_date"] + " between " + tokens["eta_start"] + " and " + tokens["eta_end"] + ", rescheduling")

      this.setToken('orderDeliveryDate', tokens["eta_date"])
      this.setToken('orderDeliveryStartWindow', tokens["eta_start"])
      this.setToken('orderDeliveryEndWindow', tokens["eta_end"])

      this.settings.set("delivery_eta_start", orderEvent["eta2_start"])
      this.settings.set("delivery_eta_end", orderEvent["eta2_end"])
      this.settings.set("delivery_date", tokens["eta_date"])

      // deliberately not moving delivery_announced_at along with the
      // window: the announcement happened when it happened, and
      // restarting the bar on every refinement would have it crawl
      // towards a delivery that keeps stepping away from it

      // deliberately no delivery_announced trigger: the
      // announcement already happened and firing it again
      // would notify everyone twice
      await this.createDeliverySchedule(orderEvent["eta2_start"], orderEvent["eta2_end"]);
    }
    else if (orderEvent["event"] == 'groceries_delivered') {
      this.debug("Order changed to groceries_delivered, firing trigger")

      this.pruneDeliverySchedule(orderEvent["delivery_time"])

      // the van has been and gone
      this.settings.unset("delivery_underway_at")
      this._position = null

      // the delivery this trigger is about, so a flow does not
      // have to read the global tokens to know what arrived
      const data = Object.assign(
        this.app._etaTokens(this.settings.get("delivery_eta_start"), this.settings.get("delivery_eta_end")),
        { 'delivery_time': this.app.formatEtaTime(orderEvent["delivery_time"]) }
      )

      this.info("Firing the groceries delivered trigger, delivered at " + data["delivery_time"])
      await this.app.fireTrigger('groceries_delivered', this, data)

      await this.setToken('orderStatus', "groceries_delivered")

      this.changeInterval(DEFAULT_POLL_INTERVAL);

      this.settings.set("order_status", "groceries_delivered")

      // the moment itself rather than the formatted token, so the
      // widget can tell a delivery from an hour ago apart from one
      // from this morning
      this.settings.set("delivery_time", orderEvent["delivery_time"])

      // kept apart, for the widget to show when another order takes over
      const deliveryId = facts["deliveryId"] || this.settings.get("delivery_id")
      if (deliveryId) {
        this.settings.set("last_delivery", {
          "id": deliveryId,
          "etaStart": this.settings.get("delivery_eta_start") || null,
          "etaEnd": this.settings.get("delivery_eta_end") || null,
          "deliveredAt": orderEvent["delivery_time"],
          "price": this.settings.get("order_price") ?? null
        })
      }
    }
  }

  // Everything that goes wrong while polling ends up here. It used to become
  // "an unexpected error occured" on a promise nobody awaited, and crash.
  async _pollFailed(error: unknown) {
    // Checked before a rejected token: logging in again would only hand out
    // another token Picnic refuses for the same reason, and a login that
    // succeeds polls straight away, so the two would chase each other.
    if (hasCode(error, SECOND_FACTOR_REQUIRED)) {
      this._logProblem("Polling Picnic", describeError(error));
      await this._signInRequired();
      return;
    }

    if (this._isUnauthorized(error)) {
      const waiting = this._waitingOnTheUser();

      if (waiting !== null) {
        this.info("Picnic rejected the auth token while polling, but " + waiting)
        return;
      }

      this.info("Picnic rejected the auth token while polling, logging in again")

      const result = await this.login(this.settings.get('username'), this.settings.get('password'));

      if (result == "success") {
        this._logProblem("Renewing the auth token", null);
        this.info("Auth token succesfully renewed")
      } else {
        this._logProblem("Renewing the auth token", result);
        this.logState("State after Picnic refused the stored credentials");
      }
      return;
    }

    const description = describeError(error);

    // polling can run every minute: report in full when the failure starts
    if (this._logProblem("Polling Picnic", description)) {
      this.info("Polling Picnic failed, it came from: " + describeStack(error));
      this.logState("State when polling failed");
    }
  }

  // The one failure the poll answers by logging in again. It arrives as a
  // string, or as an Error with a code, either possibly wrapped.
  _isUnauthorized(error: unknown): boolean {
    for (let value: unknown = error, depth = 0; value !== undefined && value !== null && depth < 10; depth++) {
      if (String(value) == "Error: unauthorized") return true;
      if (typeof value !== 'object') return false;

      const failure = value as Failure;
      if (failure.code === UNAUTHORIZED) return true;
      if (failure.statusCode === 401) return true;
      value = failure.cause;
    }

    return false;
  }

  changeInterval(interval: number) {
    // a request that was under way when the account was removed does not
    // get to start polling for it again
    if (this._stopped) return;

    this.info("Polling Picnic every " + interval / 1000 / 60 + " minute(s)");
    clearInterval(this._runningInterval);
    this._runningInterval = setInterval(this.pollOrder.bind(this), interval);
  }

  // node-schedule returns null for a moment that already passed, which happens
  // on an app update or reboot halfway through the delivery window. Say so
  // instead of pretending the job was planned.
  _scheduleJob(runAt: Date, description: string, callback: () => void, jobs: Job[]): Job | null {
    if (this._stopped) return null;

    // an invalid date is not refused but read as a recurring spec, which
    // would fire the job every minute rather than never
    if (isNaN(runAt.getTime())) {
      this.info("Not scheduling " + description + ", the moment to run it at is unknown");
      return null;
    }

    // typed as always handing out a job, which is the very thing it does not
    const job: Job | null = schedule.scheduleJob(runAt, callback);

    if (job === null) {
      this.info("Not scheduling " + description + ", " + runAt.toString() + " has already passed");
      return null;
    }

    this.info("Scheduled " + description + " at " + runAt.toString());
    jobs.push(job);
    return job;
  }

  _cancelJobs(jobs: Job[], description: string) {
    if (jobs.length == 0) return;

    this.debug("Cancelling " + jobs.length + " scheduled " + description + " job(s)");
    jobs.forEach(job => job.cancel());
    jobs.length = 0;
  }

  cancelDeliverySchedule() {
    this._cancelJobs(this._deliveryWindowJobs, "delivery window");
    this._cancelJobs(this._deliverySoonJobs, "delivered soon");
    this._cancelJobs(this._pollRateJobs, "poll rate");
  }

  // What is left of the schedule once the groceries are on the counter. The
  // warning and the faster polling are about a delivery that is still coming,
  // so they go. The window triggers stay: they have marked the window Picnic
  // announced since they were added, not the moment the van showed up, and
  // flows are built on that. Picnic delivering early does not unannounce the
  // window. The one exception is a delivery that beats the window to it, since
  // that window never became real.
  pruneDeliverySchedule(deliveredAt: string) {
    this._cancelJobs(this._deliverySoonJobs, "delivered soon");
    this._cancelJobs(this._pollRateJobs, "poll rate");

    if (windowTriggersStillApply(this.settings.get("delivery_eta_start"), deliveredAt)) {
      this.info("Keeping the announced window triggers planned, they are about the window rather than about the delivery");
      return;
    }

    this.info("Delivered before the announced window started, so its start and end triggers have nothing left to mark");
    this._cancelJobs(this._deliveryWindowJobs, "delivery window");
  }

  // one job per unique head start, the run listener sorts out which flow gets it
  async _createDeliverySoonSchedule(deliveryStart: Date, eta_start: string, eta_end: string) {
    this._cancelJobs(this._deliverySoonJobs, "delivered soon");

    var minutesUpfront: number[] = [];

    try {
      // what the flows about this account ask for, and the ones about any
      minutesUpfront = await this.app.deliverySoonMinutes(this);
    } catch (exception) {
      this.homey.error(exception);
      return;
    }

    minutesUpfront.forEach(minutes => {
      const runAt = new Date(deliveryStart.getTime() - 1000 * 60 * minutes);

      // an announcement can arrive later than the configured head start,
      // in which case there is nothing left to warn about
      this._scheduleJob(runAt, "the delivered soon trigger, " + minutes + " minutes upfront", () => {
        this.info("Firing the delivered soon trigger, " + minutes + " minutes before the window starts")
        this.app.fireTrigger('delivery_soon', this, this.app._etaTokens(eta_start, eta_end), { 'minutes': minutes })
      }, this._deliverySoonJobs);
    });
  }

  // argument values only mean something at planning time, so a flow built or
  // changed after the announcement needs its job planned after the fact
  async rescheduleDeliverySoon() {
    if (this.settings.get("order_status") != "delivery_announced") {
      this.debug("A delivered soon flow changed, but there is no announced delivery to plan for");
      return;
    }

    const eta_start = this.settings.get("delivery_eta_start");
    const eta_end = this.settings.get("delivery_eta_end");
    const deliveryStart = new Date(eta_start);

    if (!eta_start || isNaN(deliveryStart.getTime())) {
      this.info("A delivered soon flow changed, but the delivery window is unknown");
      return;
    }

    this.debug("A delivered soon flow changed, replanning against the known delivery window");
    await this._createDeliverySoonSchedule(deliveryStart, eta_start, eta_end);
  }

  async createDeliverySchedule(eta_start: string, eta_end: string) {
    // planning is always for the one window we know about, so start over
    this.cancelDeliverySchedule();

    const deliveryStart = new Date(eta_start);
    const deliveryEnd = new Date(eta_end);

    if (!eta_start || !eta_end || isNaN(deliveryStart.getTime()) || isNaN(deliveryEnd.getTime())) {
      this.info("Not scheduling anything, the delivery window is unknown (start: " + eta_start + ", end: " + eta_end + ")");
      this.changeInterval(ORDERED_POLL_INTERVAL);
      return;
    }

    const now = new Date();
    const deliveryStartMin30 = new Date(deliveryStart.getTime() - 1000 * 60 * 30);

    // scheduling increase of the polling rate 30min before the delivery time
    if (this._scheduleJob(deliveryStartMin30, "the poll rate increase", () => {
      this.changeInterval(DELIVERY_POLL_INTERVAL);
    }, this._pollRateJobs)) {
      this.debug("Until that time, using ORDERED interval");
      this.changeInterval(ORDERED_POLL_INTERVAL);
    } else if (deliveryEnd > now) {
      this.debug("Already within 30 minutes of the delivery window, increasing the poll rate right away");
      this.changeInterval(DELIVERY_POLL_INTERVAL);
    } else {
      this.debug("The delivery window has passed, using ORDERED interval until Picnic confirms the delivery");
      this.changeInterval(ORDERED_POLL_INTERVAL);
    }

    // schedule beginning of delivery window trigger
    this._scheduleJob(deliveryStart, "the start of the delivery window trigger", () => {
      this.info("Firing the start of the delivery window trigger")
      this.app.fireTrigger('delivery_announced_begin_time', this, this.app._etaTokens(eta_start, eta_end))
    }, this._deliveryWindowJobs);

    // schedule ending of delivery window trigger
    this._scheduleJob(deliveryEnd, "the end of the delivery window trigger", () => {
      this.info("Firing the end of the delivery window trigger")
      this.app.fireTrigger('delivery_announced_end_time', this, this.app._etaTokens(eta_start, eta_end))
    }, this._deliveryWindowJobs);

    await this._createDeliverySoonSchedule(deliveryStart, eta_start, eta_end);
  }

  async setCountry(country: string) {
    this.debug("Setting country to: " + country);
    await this.settings.set("country", country.toLowerCase());
    this.setUrl()
  }

  async setUrl() {
    switch (this.settings.get("country")) {
      case "nl":
        this.info("Using the NL endpoint")
        this.settings.set("url", "storefront-prod.nl.picnicinternational.com")
        break;
      case "de":
        this.info("Using the DE endpoint")
        this.settings.set("url", "storefront-prod.de.picnicinternational.com")
        break;
    }
  }

  // Why the app cannot get itself a session, when the reason is the user
  // rather than anything it could do about it. Both reasons end at the
  // settings page: one has a code waiting to be typed in, the other needs the
  // sign-in that has Picnic send a code in the first place.
  _waitingOnTheUser(): string | null {
    if (twofactor.awaitingVerification(this._twoFactorState())) {
      return "a 2FA code is still waiting to be verified on the settings page";
    }

    if (this.settings.get("2fa_signin_required") === true) {
      return "Picnic wants a 2FA code, which only a sign-in on the settings page asks for";
    }

    return null;
  }

  // The poll runs as often as every minute and this state lasts until someone
  // acts on it, so say it when it starts rather than on every attempt.
  _reportWaitingOnTheUser() {
    const reason = this._waitingOnTheUser();

    if (reason === null || reason === this._waitingLogged) return;

    this._waitingLogged = reason;
    this.info("Not polling: " + reason)
  }

  // The 2FA state the decisions in lib/twofactor.ts are made on.
  _twoFactorState(): twofactor.TwoFactorState {
    return {
      pendingToken: this.settings.get("x-picnic-auth-pending"),
      pendingFlag: this.settings.get("2fa_pending") === true,
      codeRequestedAt: this.settings.get("2fa_code_requested_at")
    };
  }

  // Nothing about the second factor is outstanding any more, so the app is
  // free to log in on its own again.
  _clearPendingVerification() {
    this.settings.unset("x-picnic-auth-pending");
    this.settings.unset("2fa_code_requested_at");
    this.settings.unset("2fa_signin_required");
    this.settings.set("2fa_pending", false);
    this._waitingLogged = null;
  }

  // Picnic will only hand out a session once a code it sent over SMS is
  // verified, and the app does not ask for that code: doing so on its own
  // initiative is a text message the user never asked for, and the hourly
  // poll made it an hourly text message. So the login stops here and waits
  // for a sign-in on the settings page, which is the one place someone is
  // holding the phone the code goes to.
  async _signInRequired() {
    const alreadyKnown = this.settings.get("2fa_signin_required") === true;

    this.settings.unset("x-picnic-auth");
    this._clearPendingVerification();
    this.settings.set("2fa_signin_required", true);

    this.info("Picnic wants a 2FA code, which the app does not request by itself: waiting for a sign-in on the settings page")

    // an open dashboard would otherwise go on showing the last order it
    // was told about as if it were still being followed
    await this._publishDeliveryState();

    // The poll stops at this state, so it will not come back through here:
    // this is the one chance to say so, and saying it twice would take a
    // second login that only the user can start anyway.
    if (alreadyKnown) return;

    await this._notify("notifications.2fa-signin", "the sign-in Picnic wants");
  }

  /**
   * Logs in with the given credentials.
   *
   * @param options requestedByUser for a login someone is waiting on, which
   *        is always worth an SMS: they are holding the phone
   * @returns "success", "2fa_required", or what went wrong
   */
  async login(username: string, password: string, options?: { requestedByUser?: boolean }): Promise<string> {
    if (this._stopped) return 'Problem with request or authentication failed.';

    const requestedByUser = !!(options && options.requestedByUser);

    var post_data = {
      key: username,
      secret: md5(password),
      client_id: 30100
    };

    this.debug("Logging in with: " + username + " in: " + this.settings.get("country"))
    this.debug("To URL: " + this.settings.get("url"))
    this.info("Logging in to the " + (this.settings.get("country") || "unknown") + " store")
    var json_data = JSON.stringify(post_data)

    var request = {
      hostname: this.settings.get("url"),
      port: 443,
      path: '/api/15/user/login',
      method: 'POST',
      timeout: 5000,
      headers: {
        "User-Agent": "okhttp/3.9.0",
        "Content-Type": "application/json; charset=UTF-8",
        "client_id": "30100",
        "device_id": PICNIC_DID,
        "x-picnic-did": PICNIC_DID,
        "x-picnic-agent": PICNIC_AGENT
      }
    }

    return new Promise((resolve) => {
      const req = http.request(request, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode == 200) {
            this.debug("Authentication succeeded.")
            this.debug("JWT:" + res.headers['x-picnic-auth'])

            let responseData: PicnicJson = {};
            try { responseData = JSON.parse(body); } catch (e) { /* empty or non-json body is fine */ }

            this.settings.set("username", username)
            this.settings.set("password", password)

            if (responseData.second_factor_authentication_required === true) {
              // an SMS is only ever worth sending to someone who
              // is waiting for it, so a login the app made on its
              // own stops short of asking for a code
              if (requestedByUser === false) {
                this._signInRequired().then(() => resolve("2fa_signin_required"));
                return
              }

              this.info("Login needs a 2FA code, requesting one over SMS")

              // A code is verified against the token the login it
              // came from handed out, so the two are stored
              // together: keeping a token from an earlier login
              // would make the code that arrives now fail.
              this._clearPendingVerification()
              this.settings.set("2fa_pending", true)
              this.settings.unset("x-picnic-auth")
              this.settings.set("x-picnic-auth-pending", res.headers['x-picnic-auth'])

              this.generate2FACode("SMS")
                .then(() => resolve("2fa_required"), () => resolve("2fa_required"));
            } else {
              this._clearPendingVerification()
              this.settings.set("x-picnic-auth", res.headers['x-picnic-auth'])
              this.info("Login accepted by Picnic, auth token stored")
              this.pollOrder();
              resolve("success");
            }
          }
          else {
            this.info("Login refused by Picnic (HTTP " + res.statusCode + ")")
            this.changeInterval(DEFAULT_POLL_INTERVAL);
            resolve('Problem with request or authentication failed.');
          }
        });
      });

      req.on('error', (e) => {
        this.info("Login request to " + request.hostname + " failed: " + e.message)
        resolve('Problem with request or authentication failed.');
      });

      req.write(json_data);
      req.end();
    });
  }

  // The only thing in the app that has Picnic send a text message, and the
  // login someone started on the settings page is the only thing that calls it.
  async generate2FACode(channel?: string): Promise<string> {
    var json_data = JSON.stringify({ channel: channel || "SMS" });
    var options = {
      hostname: this.settings.get("url"),
      port: 443,
      path: '/api/15/user/2fa/generate',
      method: 'POST',
      timeout: 5000,
      headers: {
        "User-Agent": "okhttp/3.9.0",
        "Content-Type": "application/json; charset=UTF-8",
        "x-picnic-auth": this.settings.get("x-picnic-auth-pending") || this.settings.get("x-picnic-auth"),
        "x-picnic-did": PICNIC_DID,
        "x-picnic-agent": PICNIC_AGENT
      }
    }

    this.debug("Requesting 2FA code via " + (channel || "SMS"))

    return new Promise((resolve, reject) => {
      const req = http.request(options, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
            // what tells a later login that a usable code is out there
            this.settings.set("2fa_code_requested_at", Date.now())
            this.info("Picnic sent a 2FA code")
            resolve("success");
          } else {
            this.info("Picnic refused to send a 2FA code (HTTP " + res.statusCode + ")")
            reject(new Error("2FA code request failed: " + res.statusCode));
          }
        });
      });

      req.on('error', (e) => {
        this.info("The request for a 2FA code failed: " + e.message)
        reject(e);
      });

      req.write(json_data);
      req.end();
    });
  }

  async verify2FACode(otp: unknown): Promise<string> {
    var json_data = JSON.stringify({ otp: String(otp || "") });
    var options = {
      hostname: this.settings.get("url"),
      port: 443,
      path: '/api/15/user/2fa/verify',
      method: 'POST',
      timeout: 5000,
      headers: {
        "User-Agent": "okhttp/3.9.0",
        "Content-Type": "application/json; charset=UTF-8",
        "x-picnic-auth": this.settings.get("x-picnic-auth-pending") || this.settings.get("x-picnic-auth"),
        "x-picnic-did": PICNIC_DID,
        "x-picnic-agent": PICNIC_AGENT
      }
    }

    this.debug("Verifying 2FA code")

    return new Promise((resolve) => {
      const req = http.request(options, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
            const newAuth = res.headers['x-picnic-auth'];
            if (newAuth) {
              this.info("2FA code accepted, Picnic handed out a new auth token")
              this.settings.set("x-picnic-auth", newAuth);
            } else if (this.settings.get("x-picnic-auth-pending")) {
              // the login moved the token to the pending key and
              // unset x-picnic-auth, so there is no existing token
              // to keep: the pending one is the verified one now
              this.info("2FA code accepted, keeping the auth token from the login")
              this.settings.set("x-picnic-auth", this.settings.get("x-picnic-auth-pending"));
            } else {
              this.info("2FA code accepted, but there is no auth token to store, so logging in again is needed")
            }

            // nothing is waiting to be verified any more, in all
            // three cases: leaving it pending would stop the poll
            // from ever logging in again
            this._clearPendingVerification();

            this.pollOrder();
            resolve("success");
          } else {
            // a code the settings page puts in words, rather than the
            // words themselves: only that page knows the language
            this.info("Picnic rejected the 2FA code (HTTP " + res.statusCode + ")")
            resolve("invalid_code");
          }
        });
      });

      req.on('error', (e) => {
        this.info("The 2FA verification request failed: " + e.message)
        resolve("Problem with request or 2FA verification failed.");
      });

      req.write(json_data);
      req.end();
    });
  }

  // The way out of a login that cannot be finished: a code that never arrived,
  // one that expired while the phone was in another room. Nothing is sent
  // here, and no notification either, since whoever pressed this is looking
  // at the page that tells them what to do next.
  async cancelPendingVerification() {
    this._clearPendingVerification();
    this.settings.set("2fa_signin_required", true);

    this.info("The waiting 2FA code was given up on from the settings page, so a sign-in is needed to have a new one sent")

    return "OK";
  }

  async getOrderStatusFromSettings() {
    return this.settings.get("order_status");
  }

  async resetOrderStatus() {
    this._stopWatchingVan();
    this.settings.set("order_status", "");
    // the order that is open is announced again after a reset
    this.settings.unset("orders_announced");
  }

  // Whether Picnic still accepts the token we have. Only Picnic refusing the
  // credentials is "NOT OK": a call that never got an answer says nothing
  // about them, and saying NOT OK anyway sends people looking for a login
  // problem they do not have. The outcome is logged unconditionally, the
  // check runs when someone opens the settings page and the status code is
  // the one thing needed to tell these cases apart afterwards.
  async getStatus(): Promise<string> {
    this.logState("State when the settings page was opened")

    const twoFactor = this._twoFactorState();

    if (twofactor.verificationPending(twoFactor)) {
      if (twofactor.codeIsUsable(twoFactor, Date.now())) {
        this.info("Authentication check: a 2FA code is still waiting to be verified")
        return "2FA PENDING";
      }

      // Saying a code is waiting sends someone looking for a text message
      // that Picnic will refuse by the time they find it.
      this.info("Authentication check: the 2FA code this login was waiting for is too old to still work, so a sign-in is needed to have a new one sent")
      return "SIGN IN NEEDED";
    }

    // Picnic accepted the credentials and then asked for a second factor,
    // so this is not a credential problem: it is a code nobody has yet,
    // and saving the login here is what has Picnic send one.
    if (this.settings.get("2fa_signin_required") === true) {
      this.info("Authentication check: Picnic wants a 2FA code, so a sign-in is needed to have one sent")
      return "SIGN IN NEEDED";
    }

    const token = this.settings.get("x-picnic-auth");

    if (!token) {
      this.info("Authentication check: no auth token stored, so there is nothing to check")
      return "NOT OK";
    }

    var options = {
      hostname: this.settings.get("url"),
      port: 443,
      path: '/api/15/cart',
      method: 'GET',
      timeout: 5000,
      headers: {
        "User-Agent": "okhttp/3.9.0",
        "Content-Type": "application/json; charset=UTF-8",
        "x-picnic-auth": token,
        "x-picnic-did": PICNIC_DID,
        "x-picnic-agent": PICNIC_AGENT
      }
    }

    return new Promise((resolve) => {
      const req = http.request(options, (res) => {
        if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
          // the body is not used, reading it releases the socket
          res.resume();
          this.info("Authentication check: Picnic accepted the token on " + options.path + " (HTTP " + res.statusCode + ")")
          return resolve("OK");
        }

        // a refusal is read, because it is the body that tells a token
        // Picnic rejects apart from one waiting on its second factor
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (hasCode(refusal(res.statusCode, body, "the cart"), SECOND_FACTOR_REQUIRED)) {
            // the credentials are fine, a code is what is missing, and
            // saving the login on this page is what has Picnic send one
            this.info("Authentication check: Picnic wants a 2FA code before it accepts the token on " + options.path + " (HTTP " + res.statusCode + ")")
            resolve("SIGN IN NEEDED");
          }
          else if (res.statusCode == 401 || res.statusCode == 403) {
            this.info("Authentication check: Picnic refused the token on " + options.path + " (HTTP " + res.statusCode + ")")
            resolve("NOT OK");
          }
          else {
            this.info("Authentication check: unexpected answer from Picnic on " + options.path + " (HTTP " + res.statusCode + ")")
            resolve("UNKNOWN (HTTP " + res.statusCode + ")");
          }
        });
      });

      req.on('timeout', () => {
        // a socket timeout does not end the request by itself, without
        // this the promise would never settle and the settings page
        // would sit on "loading..." forever
        req.destroy(new Error("no response within " + options.timeout + "ms"));
      });

      req.on('error', (e) => {
        this.info("Authentication check: could not reach " + options.hostname + ": " + e.message)
        resolve("UNKNOWN (" + e.message + ")");
      });

      req.end();
    });
  }
  // What Picnic says about the deliveries that are open, as it said it.
  async getOrderStatus(): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.utils.getOrderStatus().then(content => {
        if (DEBUG) {
          this.debug("Order info received, raw json:")
          //this.debug(this.settings.get("x-picnic-auth"))
          this.debug(content)
        }
        if (typeof content == 'undefined') return reject(new Error("Picnic answered the order request with nothing at all"));

        this._logResponse("POST /api/15/deliveries/summary [\"CURRENT\"]", content);

        var summary: unknown;
        try {
          summary = JSON.parse(content);
          // only now, an answer that cannot be read is not an answer
          this._logProblem("Retrieving the order", null);
          // what the widget measures the stored state against: what
          // Picnic has not confirmed in a long time is not shown as news
          this.settings.set("order_checked_at", new Date().toISOString());
        } catch (exception) {
          // the answer is the only thing that explains why it could not be read
          return reject(toError(exception, "The order info from Picnic could not be read, it answered " + describeBody(content)));
        }

        return resolve(summary)
      })
        .catch(error => {
          this._logProblem("Retrieving the order", describeError(error))
          reject(error)
        })
    })
  };
}
