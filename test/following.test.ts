// Boots the real app.ts against a stub of Homey and of Picnic, on a clock the
// test moves itself: which of several orders is followed, and what the flows
// about the van hear and when.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert';
import path from 'path';
import Module from 'module';
import type PicnicApp from '../app';
import type { PicnicHomey } from '../lib/baseclass';

type Resolver = (this: unknown, request: string, ...rest: unknown[]) => string;
const loader = Module as unknown as { _resolveFilename: Resolver };

const resolve = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) {
  if (request === 'homey') return path.join(__dirname, 'support', 'homey.ts');
  return resolve.call(this, request, ...rest);
};

const Picnic: typeof PicnicApp = require('../app');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-07-28T10:00:00.000Z");

const at = (offset: number) => new Date(START + offset).toISOString();

// setImmediate is the one timer the tests leave alone
async function settle() {
  for (let i = 0; i < 30; i++) await new Promise<void>(done => setImmediate(done));
}

interface Van { inProgress: boolean, eta: number }

async function boot(t: TestContext, options: { minutes?: number[], settings?: Record<string, unknown> } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: START });

  const settings: Record<string, any> = Object.assign({
    "country": "nl", "username": "someone", "password": "secret", "orders_announced": []
  }, options.settings);
  const fired: { card: string, tokens: any, state: any }[] = [];
  const updated: Record<string, () => void> = {};
  const tokens: Record<string, unknown> = {};
  const picnic = { summary: [] as unknown[], van: null as Van | null, asked: 0, minutes: options.minutes || [] };

  const trigger = (id: string) => ({
    registerRunListener() { return this; },
    on(event: string, listener: () => void) { updated[id] = listener; },
    trigger: async (tokens: any, state: any) => { fired.push({ card: id, tokens, state }); },
    getArgumentValues: async () => id == 'driver_arriving' ? picnic.minutes.map(minutes => ({ minutes })) : []
  });
  const card = (): any => ({
    registerRunListener: card, registerAutocompleteListener: card, registerArgumentAutocompleteListener: card, getArgument: card
  });

  const homey = {
    log() { }, error() { },
    manifest: { version: "test" },
    settings: {
      get: (key: string) => (key in settings ? settings[key] : null),
      set: (key: string, value: unknown) => { settings[key] = value; },
      unset: (key: string) => { delete settings[key]; },
      getKeys: () => Object.keys(settings)
    },
    clock: { getTimezone: () => "Europe/Amsterdam" },
    i18n: { getLanguage: () => "en" },
    __: (key: string) => key,
    flow: {
      createToken: async (id: string) => ({ setValue: async (value: unknown) => { tokens[id] = value; } }),
      unregisterToken: async () => { },
      getTriggerCard: trigger, getConditionCard: card, getActionCard: card
    },
    api: { realtime: async () => { } },
    notifications: { createNotification: async () => { } }
  };

  const app = new Picnic();
  app.homey = Object.assign(homey, { app }) as unknown as PicnicHomey;
  app.onInit();

  const account = app.account()!;
  account.utils.getOrderStatus = async () => JSON.stringify(picnic.summary);
  account.utils.getCart = async () => JSON.stringify({ total_price: 0, total_count: 0, items: [] });
  account.utils.getDelivery = async () => "{}";
  account.utils.getWalletTransactions = async () => "[]";
  account.utils.getDeliveryPosition = async () => {
    picnic.asked++;
    return picnic.van === null ? "" : JSON.stringify({
      scenario_in_progress: picnic.van.inProgress, eta: START + picnic.van.eta,
      eta_window: { start: at(picnic.van.eta - 10 * MINUTE), end: at(picnic.van.eta + 10 * MINUTE) }
    });
  };
  settings["x-picnic-auth"] = "token";
  account.watchVan();
  await settle();

  t.after(async () => {
    await app.onUninit();
    app._removeFailureHandlers();
  });

  return {
    account, settings, picnic, updated, tokens,
    cards: (id: string) => fired.filter(entry => entry.card == id),
    names: () => fired.map(entry => entry.card),
    poll: async () => { await account.pollOrder(); await settle(); },
    // in steps, so what a timer sets off is done before the next one is due
    pass: async (time: number, step: number = 5 * SECOND) => {
      for (let gone = 0; gone < time; gone += step) { t.mock.timers.tick(step); await settle(); }
    }
  };
}

function order(id: string, start: number, extra?: object) {
  return Object.assign({
    delivery_id: id,
    slot: { window_start: at(start), window_end: at(start + HOUR), cut_off_time: at(start - 12 * HOUR) },
    orders: [{ total_price: id == "A" ? 5000 : 7000 }]
  }, extra);
}

const eta2 = (start: number) => ({ eta2: { start: at(start), end: at(start + 20 * MINUTE) } });

test('an order placed for later is announced, and the first one due stays the one followed', async t => {
  const { settings, picnic, poll, names, cards, account } = await boot(t);

  picnic.summary = [order("A", 5 * HOUR, eta2(5 * HOUR))];
  await poll();
  picnic.summary = [order("B", 72 * HOUR), order("A", 5 * HOUR, eta2(5 * HOUR))];
  await poll();
  await poll();

  assert.deepStrictEqual(names(), ["delivery_announced", "groceries_ordered"]);
  assert.strictEqual(cards("groceries_ordered")[0].tokens.price, 70);
  assert.strictEqual(settings["delivery_id"], "A");
  assert.strictEqual(settings["order_status"], "delivery_announced");
  assert.strictEqual(settings["delivery_eta_start"], at(5 * HOUR));
  assert.strictEqual(account._deliveryWindowJobs.length, 2);
});

test('once the first is delivered the next is followed from the same poll on, without being announced again', async t => {
  const { settings, picnic, poll, names } = await boot(t);

  picnic.summary = [order("A", 5 * HOUR)];
  await poll();
  picnic.summary = [order("B", 72 * HOUR), order("A", 5 * HOUR)];
  await poll();
  picnic.summary = [order("B", 72 * HOUR)];
  await poll();
  await poll();

  assert.deepStrictEqual(names(), ["groceries_ordered", "groceries_ordered", "groceries_delivered"]);
  assert.strictEqual(settings["delivery_id"], "B");
  assert.strictEqual(settings["order_status"], "groceries_ordered");
  assert.strictEqual(settings["order_price"], 70);
  assert.strictEqual(settings["delivery_eta_start"], at(72 * HOUR));
  assert.strictEqual(settings["delivery_cut_off"], at(60 * HOUR));
});

test('a first delivery Picnic stamps as delivered makes way for the next as well', async t => {
  const { settings, picnic, poll, cards } = await boot(t);

  picnic.summary = [order("A", 5 * HOUR)];
  await poll();
  picnic.summary = [order("B", 72 * HOUR, eta2(72 * HOUR)), order("A", 5 * HOUR, { delivery_time: { start: at(-MINUTE) } })];
  await poll();

  assert.strictEqual(cards("groceries_delivered").length, 1);
  assert.strictEqual(settings["delivery_id"], "B");
  assert.strictEqual(settings["order_status"], "delivery_announced");
  assert.strictEqual(settings["order_price"], 70);
});

test('an order due before the one being followed takes its place, which is not a delivery', async t => {
  const { settings, picnic, poll, names } = await boot(t);

  picnic.summary = [order("B", 72 * HOUR)];
  await poll();
  picnic.summary = [order("A", 24 * HOUR), order("B", 72 * HOUR)];
  await poll();
  assert.strictEqual(settings["delivery_id"], "A");

  picnic.summary = [order("B", 72 * HOUR)];
  await poll();
  assert.strictEqual(settings["delivery_id"], "B");
  assert.deepStrictEqual(names(), ["groceries_ordered", "groceries_ordered", "groceries_delivered"]);
});

test('an update with orders already open does not announce them again', async t => {
  const { settings, picnic, poll, names } = await boot(t, {
    settings: { "orders_announced": null, "order_status": "groceries_ordered", "delivery_id": "B", "delivery_eta_start": at(72 * HOUR), "delivery_eta_end": at(73 * HOUR) }
  });

  picnic.summary = [order("B", 72 * HOUR), order("A", 24 * HOUR)];
  await poll();

  assert.deepStrictEqual(names(), []);
  assert.strictEqual(settings["delivery_id"], "A");
  assert.strictEqual(settings["delivery_eta_start"], at(24 * HOUR));
});

test('the widget shows the delivery that was made for four hours, and then the next order', async t => {
  const { account, settings, picnic, poll, pass } = await boot(t);

  picnic.summary = [order("A", 5 * HOUR)];
  await poll();
  picnic.summary = [order("B", 72 * HOUR), order("A", 5 * HOUR)];
  await poll();
  picnic.summary = [order("B", 72 * HOUR)];
  await poll();

  const before = await account.getDeliveryWidgetState();
  assert.strictEqual(before.state, "delivered");
  assert.strictEqual(before.price, 50);
  assert.strictEqual(settings["delivery_id"], "B", "while the app follows the next one");

  await pass(4 * HOUR + MINUTE, 10 * MINUTE);
  const after = await account.getDeliveryWidgetState();
  assert.strictEqual(after.state, "ordered");
  assert.strictEqual(after.price, 70);
});

test('a next order that cannot wait gets the widget right away', async t => {
  const { account, picnic, poll } = await boot(t);

  picnic.summary = [order("A", HOUR)];
  await poll();
  picnic.summary = [order("B", 3 * HOUR), order("A", HOUR)];
  await poll();
  picnic.summary = [order("B", 3 * HOUR)];
  await poll();

  assert.strictEqual((await account.getDeliveryWidgetState()).state, "ordered");
});

test('without a flow or a dashboard the van is followed every minute, and the token says when it arrives', async t => {
  const { picnic, poll, pass, tokens } = await boot(t);
  const live = () => tokens["order_deliveryliveeta"];

  picnic.summary = [order("A", HOUR, eta2(HOUR))];
  await poll();
  await pass(5 * MINUTE);
  assert.strictEqual(live(), "", "the van has not left");

  picnic.van = { inProgress: true, eta: 70 * MINUTE };
  await pass(MINUTE);
  assert.strictEqual(live(), "13:10");

  picnic.van.eta = 75 * MINUTE;
  await pass(MINUTE);
  assert.strictEqual(live(), "13:15");

  // inside the window as well: nothing is counting down
  await pass(55 * MINUTE);
  const before = picnic.asked;
  await pass(10 * MINUTE);
  assert.ok(Math.abs(picnic.asked - before - 10) <= 1, "asked " + (picnic.asked - before) + " times in ten minutes");

  picnic.summary = [];
  await poll();
  assert.strictEqual(live(), "", "delivered");
});

test('a delivery that is never seen to be made does not leave an old arrival in the token', async t => {
  const { account, picnic, poll, pass, tokens } = await boot(t);

  picnic.van = { inProgress: true, eta: 10 * MINUTE };
  picnic.summary = [order("A", 5 * MINUTE, eta2(5 * MINUTE))];
  await poll();
  assert.strictEqual(tokens["order_deliveryliveeta"], "12:10");

  await pass(3 * HOUR + 30 * MINUTE, 30 * SECOND);
  assert.strictEqual(tokens["order_deliveryliveeta"], "");

  const asked = picnic.asked;
  await pass(10 * MINUTE, 30 * SECOND);
  assert.strictEqual(picnic.asked, asked);
  assert.strictEqual(account.settings.get("order_status"), "delivery_announced");
});

test('the van is asked about from three hours before the window, every minute, and every ten seconds inside it', async t => {
  const { picnic, poll, pass } = await boot(t, { minutes: [5] });

  picnic.summary = [order("A", 5 * HOUR, eta2(5 * HOUR))];
  await poll();
  await pass(2 * HOUR - MINUTE, MINUTE);
  assert.strictEqual(picnic.asked, 0);

  await pass(2 * MINUTE);
  const opened = picnic.asked;
  assert.ok(opened >= 1);

  await pass(10 * MINUTE);
  assert.ok(Math.abs(picnic.asked - opened - 10) <= 1, "asked " + (picnic.asked - opened) + " times in ten minutes");

  await pass(2 * HOUR + 50 * MINUTE, 10 * SECOND);
  const inside = picnic.asked;
  await pass(5 * MINUTE);
  assert.ok(Math.abs(picnic.asked - inside - 30) <= 2, "asked " + (picnic.asked - inside) + " times in five minutes");

  // delivered: nothing left to ask about
  picnic.summary = [];
  await poll();
  const done = picnic.asked;
  await pass(5 * MINUTE);
  assert.strictEqual(picnic.asked, done);
});

test('the flows hear the van leave once, and arrive in time however often the arrival moves', async t => {
  const { picnic, poll, pass, cards } = await boot(t, { minutes: [5, 1] });

  picnic.summary = [order("A", HOUR, eta2(HOUR))];
  await poll();
  await pass(30 * MINUTE);
  assert.strictEqual(cards("driver_underway").length, 0);

  picnic.van = { inProgress: true, eta: 70 * MINUTE };
  await pass(30 * MINUTE);
  assert.strictEqual(cards("driver_underway").length, 1);
  assert.strictEqual(cards("driver_underway")[0].tokens.eta, "13:10");

  // at 60 minutes: two minutes later than it was going to be
  picnic.van.eta = 72 * MINUTE;
  await pass(6 * MINUTE);
  assert.strictEqual(cards("driver_arriving").length, 0, "five minutes before the old arrival has gone by");

  await pass(MINUTE + 10 * SECOND);
  assert.deepStrictEqual(cards("driver_arriving").map(entry => [entry.state.minutes, entry.tokens.minutes_left]), [[5, 5]]);

  // held up after the first warning, which is not given twice
  picnic.van.eta = 76 * MINUTE;
  await pass(7 * MINUTE + 40 * SECOND);
  assert.strictEqual(cards("driver_arriving").length, 1);
  await pass(20 * SECOND);
  assert.deepStrictEqual(cards("driver_arriving").map(entry => entry.state.minutes), [5, 1]);
  assert.strictEqual(cards("driver_underway").length, 1);
});

test('a van that is already closer than asked for fires right away, saying how close', async t => {
  const { picnic, poll, cards } = await boot(t, { minutes: [30] });

  picnic.van = { inProgress: true, eta: 12 * MINUTE };
  picnic.summary = [order("A", 5 * MINUTE, eta2(5 * MINUTE))];
  await poll();

  assert.deepStrictEqual(cards("driver_arriving").map(entry => [entry.state.minutes, entry.tokens.minutes_left]), [[30, 12]]);
});

test('a restart on the way does not repeat what the flows already heard', async t => {
  const { picnic, pass, names } = await boot(t, {
    minutes: [30],
    settings: {
      "order_status": "delivery_announced", "delivery_id": "A", "delivery_eta_start": at(5 * MINUTE), "delivery_eta_end": at(25 * MINUTE),
      "delivery_underway_at": at(-30 * MINUTE), "arrival_announced": { id: "A", minutes: [30] }, "order_checked_at": at(0)
    }
  });

  picnic.summary = [order("A", 5 * MINUTE, eta2(5 * MINUTE))];
  picnic.van = { inProgress: true, eta: 12 * MINUTE };
  await pass(3 * MINUTE);

  assert.ok(picnic.asked > 0);
  assert.deepStrictEqual(names().filter(name => name.startsWith("driver_")), []);
});

test('a flow saved while the van is on its way is still in time', async t => {
  const { picnic, poll, pass, updated, cards } = await boot(t);

  picnic.summary = [order("A", HOUR, eta2(HOUR))];
  await poll();
  await pass(5 * MINUTE);

  picnic.van = { inProgress: true, eta: 20 * MINUTE };
  picnic.minutes = [5];
  updated['driver_arriving']();
  await pass(11 * MINUTE);

  assert.strictEqual(cards("driver_arriving").length, 1);
});

test('an account without an order is polled on, so its first order is noticed without a dashboard', async t => {
  const { settings, picnic, poll, pass, names } = await boot(t);

  // signed in with nothing ordered
  await poll();
  assert.deepStrictEqual(names(), []);

  picnic.summary = [order("A", 48 * HOUR)];
  await pass(6 * HOUR + MINUTE, 10 * MINUTE);

  assert.deepStrictEqual(names(), ["groceries_ordered"]);
  assert.strictEqual(settings["delivery_id"], "A");
});

test('a first poll that fails is tried again', async t => {
  const { account, picnic, poll, pass, names } = await boot(t);
  const answer = account.utils.getOrderStatus;

  account.utils.getOrderStatus = async () => { throw new Error("no connection"); };
  await poll();

  account.utils.getOrderStatus = answer;
  picnic.summary = [order("A", 48 * HOUR)];
  await pass(6 * HOUR + MINUTE, 10 * MINUTE);

  assert.deepStrictEqual(names(), ["groceries_ordered"]);
});

test('signing out and in again starts the polling again', async t => {
  const { account, settings, picnic, poll, pass, names } = await boot(t);

  await poll();
  await account.signOut();
  assert.strictEqual(account._runningInterval, undefined);

  Object.assign(settings, { "username": "someone", "password": "secret", "x-picnic-auth": "token" });
  await poll();
  picnic.summary = [order("A", 48 * HOUR)];
  await pass(6 * HOUR + MINUTE, 10 * MINUTE);

  assert.deepStrictEqual(names(), ["groceries_ordered"]);
});

test('signing out while the van is on its way empties the token', async t => {
  const { account, picnic, poll, tokens } = await boot(t);

  picnic.van = { inProgress: true, eta: 10 * MINUTE };
  picnic.summary = [order("A", 5 * MINUTE, eta2(5 * MINUTE))];
  await poll();
  assert.strictEqual(tokens["order_deliveryliveeta"], "12:10");

  await account.signOut();
  assert.strictEqual(tokens["order_deliveryliveeta"], "");
});
